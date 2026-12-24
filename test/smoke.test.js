const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const readSrc = name => fs.readFileSync(path.join(ROOT, name), 'utf8');

function flush(turns = 10) {
  let p = Promise.resolve();
  for (let i = 0; i < turns; i++) p = p.then(() => {});
  return p;
}

function makeChromeStorage(initial = {}) {
  const data = { ...initial };
  const listeners = [];
  return {
    data,
    listeners,
    local: {
      async get(defaults) {
        if (typeof defaults === 'string') return { [defaults]: data[defaults] };
        const out = {};
        for (const [k, v] of Object.entries(defaults)) {
          out[k] = Object.prototype.hasOwnProperty.call(data, k) ? data[k] : v;
        }
        return out;
      },
      async set(obj) {
        const changes = {};
        for (const [k, v] of Object.entries(obj)) {
          changes[k] = { oldValue: data[k], newValue: v };
          data[k] = v;
        }
        for (const fn of listeners) fn(changes, 'local');
      },
    },
    onChanged: {
      addListener(fn) { listeners.push(fn); },
    },
  };
}

test('manifest.json is valid JSON with version 1.4.1', () => {
  const manifest = JSON.parse(readSrc('manifest.json'));
  assert.equal(manifest.version, '1.4.1');
  assert.equal(manifest.manifest_version, 3);
});

test('background.js gates keepAwake and handles delay/keep-awake messages', async () => {
  const updated = [];
  const autoDisc = new Map([[1, true], [2, true], [3, true]]);
  let messageHandler = null;
  const chrome = {
    alarms: {
      get(_name, cb) { cb({ name: 'glpi-planejador-tick' }); },
      create() {},
      onAlarm: { addListener() {} },
    },
    runtime: {
      onInstalled: { addListener() {} },
      onStartup: { addListener() {} },
      onMessage: { addListener(fn) { messageHandler = fn; } },
    },
    tabs: {
      onActivated: { addListener() {} },
      async query() { return []; },
      async get(id) { return { id, active: true, autoDiscardable: autoDisc.get(id) ?? true }; },
      async update(id, props) {
        if ('autoDiscardable' in props) autoDisc.set(id, props.autoDiscardable);
        updated.push({ id, props });
      },
      async sendMessage() {},
    },
  };

  vm.runInNewContext(readSrc('background.js'), {
    chrome,
    console,
    setTimeout,
    clearTimeout,
  });

  const plain = v => JSON.parse(JSON.stringify(v));

  // is-active without keepAwake should not modify autoDiscardable
  const resp1 = await new Promise(resolve => {
    const keep = messageHandler({ type: 'is-active', keepAwake: false }, { tab: { id: 1 } }, resolve);
    assert.equal(keep, true);
  });
  assert.deepEqual(plain(resp1), { active: true });
  assert.equal(updated.length, 0);

  // is-active with keepAwake:true sets autoDiscardable:false
  const resp2 = await new Promise(resolve => {
    messageHandler({ type: 'is-active', keepAwake: true }, { tab: { id: 2 } }, resolve);
  });
  assert.deepEqual(plain(resp2), { active: true });
  assert.deepEqual(plain(updated), [{ id: 2, props: { autoDiscardable: false } }]);

  // direct keep-awake message awaits update and sets autoDiscardable:false
  const resp3 = await new Promise(resolve => {
    const keep = messageHandler({ type: 'keep-awake', enabled: true }, { tab: { id: 3 } }, resolve);
    assert.equal(keep, true);
  });
  assert.deepEqual(plain(resp3), { ok: true });
  assert.deepEqual(plain(updated[1]), { id: 3, props: { autoDiscardable: false } });

  // keep-awake enabled:false restores autoDiscardable:true
  const resp3b = await new Promise(resolve => {
    const keep = messageHandler({ type: 'keep-awake', enabled: false }, { tab: { id: 3 } }, resolve);
    assert.equal(keep, true);
  });
  assert.deepEqual(plain(resp3b), { ok: true });
  assert.deepEqual(plain(updated[2]), { id: 3, props: { autoDiscardable: true } });

  // delay message resolves ok
  const resp4 = await new Promise(resolve => {
    const keep = messageHandler({ type: 'delay', ms: 5 }, {}, resolve);
    assert.equal(keep, true);
  });
  assert.deepEqual(plain(resp4), { ok: true });
});

function createContentHarness({ search = '', criteria = [], isDeleted = false, tables = [], session = {}, storage = {}, sendMessageImpl, buttons = [], getModals = () => [], fastTimers = false }) {
  const store = makeChromeStorage({ enabled: true, autoRefresh: true, refreshSeconds: 60, ...storage });
  const sessionData = { ...session };
  const replacedUrls = [];
  let reloaded = 0;
  let onMessage = null;
  const winListeners = {};
  const sentMessages = [];

  const criteriaEls = criteria.map(c => ({
    name: c.name,
    value: c.value,
    disabled: !!c.disabled,
    type: c.type || 'hidden',
    checked: !!c.checked,
  }));
  const deletedEls = isDeleted ? [{ name: 'is_deleted', type: 'hidden', value: '1', checked: true }] : [];

  const document = {
    activeElement: null,
    documentElement: {},
    contains(el) { return el?._detached ? false : true; },
    dispatchEvent() {},
    querySelectorAll(sel) {
      if (sel === '[name^="criteria["]') return criteriaEls;
      if (sel === 'input[name="is_deleted"]') return deletedEls;
      if (sel === 'table') return tables;
      if (sel === 'table tbody input[type="checkbox"]:checked') {
        return tables.flatMap(t => (t._rows || []).flatMap(r => (r._cb && r._cb.checked ? [r._cb] : [])));
      }
      if (sel.includes('.modal.show')) return getModals();
      if (sel === 'button,a,[role="button"]') return buttons;
      return [];
    },
  };

  const windowObj = {
    addEventListener(evt, fn) { (winListeners[evt] ||= []).push(fn); },
    __glpiPlanejadorInstalled: false,
  };

  const location = {
    pathname: '/glpi/front/ticket.php',
    search,
    reload() { reloaded++; },
  };

  const history = {
    state: null,
    replaceState(_s, _t, url) { replacedUrls.push(url); },
  };

  const sessionStorage = {
    getItem(k) { return Object.prototype.hasOwnProperty.call(sessionData, k) ? sessionData[k] : null; },
    setItem(k, v) { sessionData[k] = String(v); },
    removeItem(k) { delete sessionData[k]; },
  };

  const chrome = {
    runtime: {
      id: 'test-ext',
      onMessage: { addListener(fn) { onMessage = fn; } },
      async sendMessage(msg) {
        sentMessages.push(msg);
        if (sendMessageImpl) return sendMessageImpl(msg);
        if (msg.type === 'is-active') return { active: true };
        return { ok: true };
      },
    },
    storage: store,
  };

  class FakeMutationObserver {
    observe() {}
    disconnect() {}
  }

  class FakeMessageChannel {
    constructor() {
      const ch = this;
      this.port1 = { onmessage: null, close() {} };
      this.port2 = { postMessage() { setImmediate(() => ch.port1.onmessage && ch.port1.onmessage()); } };
    }
  }

  let bootstrapped = false;
  const sandbox = {
    window: windowObj,
    document,
    location,
    history,
    sessionStorage,
    chrome,
    MutationObserver: FakeMutationObserver,
    MessageChannel: FakeMessageChannel,
    URLSearchParams,
    KeyboardEvent: class {},
    MouseEvent: class {},
    Event: class {},
    console: { info() {} },
    Date,
    setTimeout(fn, ms) {
      if (!bootstrapped || !fastTimers) return 1;
      return setTimeout(fn, Math.min(ms, 5));
    },
    clearTimeout,
    setInterval() { return 1; },
    clearInterval() {},
    queueMicrotask,
  };

  vm.runInNewContext(readSrc('content.js'), sandbox);
  bootstrapped = true;

  async function trigger(type) {
    return new Promise(resolve => {
      const asyncResp = onMessage({ type }, {}, resolve);
      if (!asyncResp) resolve({ ok: true });
    });
  }

  return {
    store,
    sessionData,
    replacedUrls,
    sentMessages,
    winListeners,
    getReloaded: () => reloaded,
    trigger,
    runTick: () => trigger('tick').then(() => flush(15)),
    runNow: () => trigger('run-now'),
  };
}

test('content.js pinFilterInUrl strips reset=reset and sends keep-awake on Novo list', async () => {
  const h = createContentHarness({
    search: '?reset=reset&sort=19',
    criteria: [
      { name: 'criteria[0][field]', value: '12' },
      { name: 'criteria[0][searchtype]', value: 'equals' },
      { name: 'criteria[0][value]', value: '1' },
    ],
  });

  await h.runTick();
  assert.equal(h.replacedUrls.length, 1);
  assert.ok(!h.replacedUrls[0].includes('reset='), `reset param leaked: ${h.replacedUrls[0]}`);
  assert.ok(h.replacedUrls[0].includes('sort=19'));
  assert.ok(h.replacedUrls[0].includes('is_deleted=0'));
  assert.ok(h.replacedUrls[0].includes('criteria%5B0%5D%5Bvalue%5D=1'));
  assert.ok(h.sentMessages.some(m => m.type === 'keep-awake' && m.enabled === true));
});

test('content.js locks immediately to non-Novo when status criterion is definitive non-1 and releases keep-awake', async () => {
  const h = createContentHarness({
    criteria: [
      { name: 'criteria[0][field]', value: '12' },
      { name: 'criteria[0][searchtype]', value: 'equals' },
      { name: 'criteria[0][value]', value: '2' },
    ],
    session: { glpiPlanejadorNaListaNovo: '1' },
  });

  await h.runTick();
  assert.match(h.store.data.lastMessage || '', /saiu da lista de chamados Novo/i);
  assert.ok(!h.sentMessages.some(m => m.type === 'keep-awake' && m.enabled !== false));
  assert.ok(h.sentMessages.some(m => m.type === 'keep-awake' && m.enabled === false));
});

test('content.js waits during grace window when status criterion value or searchtype is still empty', async () => {
  const h1 = createContentHarness({
    criteria: [
      { name: 'criteria[0][field]', value: '12' },
      { name: 'criteria[0][searchtype]', value: 'equals' },
      { name: 'criteria[0][value]', value: '' },
    ],
    session: { glpiPlanejadorNaListaNovo: '1' },
  });
  await h1.runTick();
  assert.equal(h1.store.data.lastMessage, undefined);

  const h2 = createContentHarness({
    criteria: [
      { name: 'criteria[0][field]', value: '12' },
      { name: 'criteria[0][value]', value: '1' },
    ],
    session: { glpiPlanejadorNaListaNovo: '1' },
  });
  await h2.runTick();
  assert.equal(h2.store.data.lastMessage, undefined);
});

test('content.js does not burn ticket attempts on pre-send UI failure and keeps max 5 logs', async () => {
  const rowCb = { checked: false, disabled: false, name: 'item[Ticket][77]', click() { this.checked = !this.checked; } };
  const row = {
    offsetWidth: 100,
    cells: [{ innerText: '77' }, { innerText: 'Novo' }],
    _cb: rowCb,
    closest() { return this; },
    querySelector(sel) {
      if (sel.includes('checkbox')) return rowCb;
      return null;
    },
  };
  const table = {
    offsetWidth: 100,
    _rows: [row],
    querySelectorAll(sel) {
      if (sel === 'thead tr') return [{ cells: [{ innerText: 'ID' }, { innerText: 'Status' }] }];
      if (sel === 'tbody tr') return [row];
      return [];
    },
  };

  const h = createContentHarness({
    criteria: [
      { name: 'criteria[0][field]', value: '12' },
      { name: 'criteria[0][searchtype]', value: 'equals' },
      { name: 'criteria[0][value]', value: '1' },
    ],
    tables: [table],
  });

  // Trigger 6 forced runs where Actions button is missing (pre-send failure)
  for (let i = 0; i < 6; i++) {
    await h.runNow();
  }
  assert.equal(h.sessionData.glpiPlanejadorTentativas, undefined);
  assert.equal(rowCb.checked, false);
  assert.match(h.store.data.lastMessage, /botão Ações.*pausado por 10 min/);
  assert.equal(h.store.data.lastLogs.length, 5);
});

test('popup.js preserves active secs input, deduplicates history, and keeps wrong-tab run error local', async () => {
  const elements = {};
  const makeEl = (id, props = {}) => {
    const listeners = {};
    const el = {
      id,
      textContent: '',
      value: '',
      checked: false,
      disabled: false,
      hidden: false,
      children: [],
      addEventListener(evt, fn) { (listeners[evt] ||= []).push(fn); },
      async trigger(evt) { for (const fn of listeners[evt] || []) await fn(); },
      appendChild(child) { this.children.push(child); },
      ...props,
    };
    elements[id] = el;
    return el;
  };
  ['state', 'toggle', 'run', 'auto', 'secs', 'last', 'historyBox', 'history'].forEach(id => makeEl(id));
  elements.secs.value = '42';

  const store = makeChromeStorage({
    enabled: true,
    autoRefresh: true,
    refreshSeconds: 60,
    lastMessage: 'Status real da aba GLPI',
    lastAt: '09:00',
    lastLogs: [
      { msg: 'Status real da aba GLPI', at: '09:00' },
      { msg: 'Anterior', at: '08:59' },
    ],
  });

  const document = {
    activeElement: elements.secs,
    getElementById(id) { return elements[id]; },
    createElement(tag) { return { tag, textContent: '' }; },
  };

  const chrome = {
    storage: store,
    tabs: {
      async query() { return [{ id: 99 }]; },
      async sendMessage() { throw new Error('Could not establish connection. Receiving end does not exist.'); },
    },
  };

  vm.runInNewContext(readSrc('popup.js'), { document, chrome, console });
  await flush(10);

  // Active secs input must not be overwritten by refresh()
  assert.equal(elements.secs.value, '42');
  // History renders only previous entries (no duplication of logs[0])
  assert.equal(elements.historyBox.hidden, false);
  assert.equal(elements.history.children.length, 1);
  assert.equal(elements.history.children[0].textContent, 'Anterior · 08:59');

  // Clicking run on a non-GLPI tab shows local warning without overwriting storage
  await elements.run.trigger('click');
  await flush(10);
  assert.match(elements.last.textContent, /Esta aba não é a lista de chamados do GLPI/);
  assert.equal(store.data.lastMessage, 'Status real da aba GLPI');
});

test('content.js locks immediately to non-Novo on trash or OR criteria', async () => {
  const trashHarness = createContentHarness({
    isDeleted: true,
    criteria: [
      { name: 'criteria[0][field]', value: '12' },
      { name: 'criteria[0][searchtype]', value: 'equals' },
      { name: 'criteria[0][value]', value: '1' },
    ],
    session: { glpiPlanejadorNaListaNovo: '1' },
  });
  await trashHarness.runTick();
  assert.match(trashHarness.store.data.lastMessage || '', /saiu da lista de chamados Novo/i);

  const orHarness = createContentHarness({
    criteria: [
      { name: 'criteria[0][field]', value: '12' },
      { name: 'criteria[0][searchtype]', value: 'equals' },
      { name: 'criteria[0][value]', value: '1' },
      { name: 'criteria[1][link]', value: 'OR' },
      { name: 'criteria[1][field]', value: '12' },
      { name: 'criteria[1][searchtype]', value: 'equals' },
      { name: 'criteria[1][value]', value: '2' },
    ],
    session: { glpiPlanejadorNaListaNovo: '1' },
  });
  await orHarness.runTick();
  assert.match(orHarness.store.data.lastMessage || '', /saiu da lista de chamados Novo/i);
});

test('content.js clears previously sent checkbox and yields before collecting rows', async () => {
  const sentCb = { checked: true, disabled: false, name: 'item[Ticket][55]', click() { this.checked = !this.checked; } };
  const row = {
    offsetWidth: 100,
    cells: [{ innerText: '55' }, { innerText: 'Em atendimento (planejado)' }],
    _cb: sentCb,
    closest() { return this; },
    querySelector(sel) { return sel.includes('checkbox') ? sentCb : null; },
  };
  sentCb.closest = () => row;
  const table = {
    offsetWidth: 100,
    _rows: [row],
    querySelectorAll(sel) {
      if (sel === 'thead tr') return [{ cells: [{ innerText: 'ID' }, { innerText: 'Status' }] }];
      if (sel === 'tbody tr') return [row];
      return [];
    },
  };

  const h = createContentHarness({
    criteria: [
      { name: 'criteria[0][field]', value: '12' },
      { name: 'criteria[0][searchtype]', value: 'equals' },
      { name: 'criteria[0][value]', value: '1' },
    ],
    tables: [table],
    session: { glpiPlanejadorEnviados: JSON.stringify(['55']) },
  });

  await h.runTick();
  await new Promise(resolve => setImmediate(resolve));
  await flush(15);
  assert.equal(sentCb.checked, false);
  assert.equal(h.sessionData.glpiPlanejadorEnviados, undefined);
  assert.doesNotMatch(h.store.data.lastMessage || '', /Erro na automação|NÃO são Novo marcados/);
});

test('content.js maybeRefresh ignores checked checkboxes in hidden or non-ticket tables', async () => {
  const hiddenCb = { checked: true };
  const hiddenTable = {
    offsetWidth: 0,
    offsetHeight: 0,
    getClientRects() { return []; },
    _rows: [{ _cb: hiddenCb }],
    querySelectorAll() { return []; },
  };
  const visibleTicketTable = {
    offsetWidth: 100,
    _rows: [],
    querySelectorAll(sel) {
      if (sel === 'thead tr') return [{ cells: [{ innerText: 'ID' }, { innerText: 'Status' }] }];
      return [];
    },
  };

  const origNow = Date.now;
  let now = 1000000;
  Date.now = () => now;
  try {
    const h = createContentHarness({
      criteria: [
        { name: 'criteria[0][field]', value: '12' },
        { name: 'criteria[0][searchtype]', value: 'equals' },
        { name: 'criteria[0][value]', value: '1' },
      ],
      tables: [hiddenTable, visibleTicketTable],
      storage: { autoRefresh: true, refreshSeconds: 15 },
    });
    now += 20000;
    await h.runTick();
    assert.equal(h.getReloaded(), 1);
  } finally {
    Date.now = origNow;
  }
});

test('content.js persists pre-send backoff across reloads and pauses for 10 min after 4 failures', async () => {
  const makeTicketTable = () => {
    const rowCb = { checked: false, disabled: false, name: 'item[Ticket][88]', click() { this.checked = !this.checked; } };
    const row = {
      offsetWidth: 100,
      cells: [{ innerText: '88' }, { innerText: 'Novo' }],
      _cb: rowCb,
      closest() { return this; },
      querySelector(sel) {
        if (sel.includes(':checked')) return rowCb.checked ? rowCb : null;
        return sel.includes('checkbox') ? rowCb : null;
      },
    };
    rowCb.closest = () => row;
    return {
      offsetWidth: 100,
      _rows: [row],
      querySelectorAll(sel) {
        if (sel === 'thead tr') return [{ cells: [{ innerText: 'ID' }, { innerText: 'Status' }] }];
        if (sel === 'tbody tr') return [row];
        return [];
      },
    };
  };

  const criteria = [
    { name: 'criteria[0][field]', value: '12' },
    { name: 'criteria[0][searchtype]', value: 'equals' },
    { name: 'criteria[0][value]', value: '1' },
  ];

  const origNow = Date.now;
  let now = 2000000;
  Date.now = () => now;
  try {
    const h = createContentHarness({
      criteria,
      tables: [makeTicketTable()],
      storage: { autoRefresh: true, refreshSeconds: 15 },
    });

    // Advance past refreshSeconds so premature reload would happen if backoff returned false on fail #2
    now += 20000;
    await h.runTick();
    await new Promise(resolve => setImmediate(resolve));
    await flush(15);
    assert.equal(JSON.parse(h.sessionData.glpiPlanejadorPreEnvio).count, 1);

    // Fail #2 triggers 1-min backoff
    now += 5000;
    await h.runTick();
    await new Promise(resolve => setImmediate(resolve));
    await flush(15);
    assert.equal(JSON.parse(h.sessionData.glpiPlanejadorPreEnvio).count, 2);
    assert.match(h.store.data.lastMessage, /aguardando 1 min/);

    // Tick 5s later must honor 1-min wait without reloading prematurely or incrementing count
    now += 5000;
    await h.runTick();
    await flush(15);
    assert.equal(h.getReloaded(), 0);
    assert.equal(JSON.parse(h.sessionData.glpiPlanejadorPreEnvio).count, 2);

    // After 1 min, Fail #3 happens and allows a reload while still blocking retry for 1 min
    now += 60000;
    await h.runTick();
    await new Promise(resolve => setImmediate(resolve));
    await flush(15);
    assert.equal(JSON.parse(h.sessionData.glpiPlanejadorPreEnvio).count, 3);

    now += 5000;
    await h.runTick();
    await flush(15);
    assert.equal(h.getReloaded(), 1);

    // Simulate reload with persisted sessionStorage: still blocked before 1 min elapses
    const hAfterReload = createContentHarness({
      criteria,
      tables: [makeTicketTable()],
      session: { ...h.sessionData },
      storage: { autoRefresh: true, refreshSeconds: 15 },
    });
    await hAfterReload.runTick();
    await flush(15);
    assert.equal(JSON.parse(hAfterReload.sessionData.glpiPlanejadorPreEnvio).count, 3);

    // After 1 min, Fail #4 hits 10-min pause
    now += 60000;
    await hAfterReload.runTick();
    await new Promise(resolve => setImmediate(resolve));
    await flush(15);
    const st = JSON.parse(hAfterReload.sessionData.glpiPlanejadorPreEnvio);
    assert.equal(st.count, 4);
    assert.match(hAfterReload.store.data.lastMessage, /pausado por 10 min/);

    // Even after another simulated reload 2 min later, must remain paused (no infinite loop)
    now += 120000;
    const hPaused = createContentHarness({
      criteria,
      tables: [makeTicketTable()],
      session: { ...hAfterReload.sessionData },
      storage: { autoRefresh: true, refreshSeconds: 15 },
    });
    await hPaused.runTick();
    await flush(15);
    assert.equal(JSON.parse(hPaused.sessionData.glpiPlanejadorPreEnvio).count, 4);
    assert.equal(hPaused.store.data.lastMessage, undefined);
  } finally {
    Date.now = origNow;
  }
});

test('content.js closes stuck modal after post-send timeout and ignores timeout when unloading', async () => {
  function makeActionFlow(onSendClick) {
    let modalOpen = false;
    let closeClicks = 0;
    const rowCb = { checked: false, disabled: false, name: 'item[Ticket][91]', click() { this.checked = !this.checked; } };
    const row = {
      offsetWidth: 100,
      cells: [{ innerText: '91' }, { innerText: 'Novo' }],
      _cb: rowCb,
      closest() { return this; },
      querySelector(sel) { return sel.includes('checkbox') ? rowCb : null; },
    };
    rowCb.closest = () => row;
    const table = {
      offsetWidth: 100,
      _rows: [row],
      querySelectorAll(sel) {
        if (sel === 'thead tr') return [{ cells: [{ innerText: 'ID' }, { innerText: 'Status' }] }];
        if (sel === 'tbody tr') return [row];
        return [];
      },
    };
    const makeOption = (value, textContent, groupLabel = '') => ({
      value,
      textContent,
      selected: false,
      parentElement: groupLabel ? { tagName: 'OPTGROUP', label: groupLabel } : null,
    });
    const makeSelect = (name, options) => ({
      name,
      value: '',
      options,
      dispatchEvent() {},
    });
    const actionSel = makeSelect('action', [makeOption('update', 'Atualizar')]);
    const fieldSel = makeSelect('field', [makeOption('12', 'Status', 'Características')]);
    const statusSel = makeSelect('status', [makeOption('3', 'Em atendimento (planejado)')]);
    const sendBtn = {
      offsetWidth: 50,
      value: 'Enviar',
      matches(s) { return s === 'input'; },
      click() { onSendClick(); },
    };
    const closeBtn = {
      click() { closeClicks++; modalOpen = false; },
    };
    const modal = {
      offsetWidth: 200,
      getAttribute() { return null; },
      matches() { return false; },
      querySelector(sel) { return sel.includes('.btn-close') ? closeBtn : null; },
      querySelectorAll(sel) {
        if (sel.includes('.modal-title')) return [{ innerText: 'Ações' }];
        if (sel === 'select') return [actionSel, fieldSel, statusSel];
        if (sel.includes('submit')) return [sendBtn];
        return [];
      },
    };
    const actionsBtn = {
      offsetWidth: 50,
      innerText: 'Ações',
      closest() { return null; },
      click() { modalOpen = true; },
    };

    const h = createContentHarness({
      criteria: [
        { name: 'criteria[0][field]', value: '12' },
        { name: 'criteria[0][searchtype]', value: 'equals' },
        { name: 'criteria[0][value]', value: '1' },
      ],
      tables: [table],
      buttons: [actionsBtn],
      getModals: () => (modalOpen ? [modal] : []),
      fastTimers: true,
    });
    return { h, getModalOpen: () => modalOpen, getCloseClicks: () => closeClicks };
  }

  // Case 1: stuck modal times out without unloading -> dialog closed so next cycle is not deadlocked
  const stuck = makeActionFlow(() => { /* modal stays open */ });
  await stuck.h.runNow();
  assert.equal(stuck.getCloseClicks(), 1);
  assert.equal(stuck.getModalOpen(), false);
  assert.match(stuck.h.store.data.lastMessage, /Falha após clicar em Enviar.*fechei a janela/);

  // Case 2: beforeunload fires after send -> returns cleanly without error or closing dialog
  let fireUnload;
  const unloadingCase = makeActionFlow(() => { fireUnload(); });
  fireUnload = () => {
    for (const fn of unloadingCase.h.winListeners.beforeunload || []) fn();
  };
  await unloadingCase.h.runNow();
  assert.equal(unloadingCase.getCloseClicks(), 0);
  assert.doesNotMatch(unloadingCase.h.store.data.lastMessage || '', /Falha/);
  assert.match(unloadingCase.h.store.data.lastMessage || '', /Enviando "Em atendimento \(planejado\)"/);
});
