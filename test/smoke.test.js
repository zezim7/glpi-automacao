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
      async get(id) { return { id, active: true, autoDiscardable: true }; },
      async update(id, props) { updated.push({ id, props }); },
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

  // direct keep-awake message sets autoDiscardable:false
  const resp3 = await new Promise(resolve => {
    const keep = messageHandler({ type: 'keep-awake' }, { tab: { id: 3, autoDiscardable: true } }, resolve);
    assert.equal(keep, false);
  });
  assert.deepEqual(plain(resp3), { ok: true });
  assert.deepEqual(plain(updated[1]), { id: 3, props: { autoDiscardable: false } });

  // delay message resolves ok
  const resp4 = await new Promise(resolve => {
    const keep = messageHandler({ type: 'delay', ms: 5 }, {}, resolve);
    assert.equal(keep, true);
  });
  assert.deepEqual(plain(resp4), { ok: true });
});

function createContentHarness({ search = '', criteria = [], isDeleted = false, tables = [], session = {}, storage = {}, sendMessageImpl }) {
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
    contains() { return true; },
    dispatchEvent() {},
    querySelectorAll(sel) {
      if (sel === '[name^="criteria["]') return criteriaEls;
      if (sel === 'input[name="is_deleted"]') return deletedEls;
      if (sel === 'table') return tables;
      if (sel === 'table tbody input[type="checkbox"]:checked') {
        return tables.flatMap(t => (t._rows || []).flatMap(r => (r._cb && r._cb.checked ? [r._cb] : [])));
      }
      if (sel.includes('.modal.show')) return [];
      if (sel === 'button,a,[role="button"]') return [];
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
    setTimeout(fn) { return setTimeout(fn, 0); }, // overridden below for non-initial
    clearTimeout,
    setInterval() { return 1; },
    clearInterval() {},
    queueMicrotask,
  };
  // Prevent the initial 1500ms setTimeout(scan, 1500) from racing our explicit trigger
  sandbox.setTimeout = () => 1;

  vm.runInNewContext(readSrc('content.js'), sandbox);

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
  assert.ok(h.sentMessages.some(m => m.type === 'keep-awake'));
});

test('content.js locks immediately to non-Novo when status criterion is definitive non-1', async () => {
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
  assert.ok(!h.sentMessages.some(m => m.type === 'keep-awake'));
});

test('content.js waits during grace window when status criterion value is still empty', async () => {
  const h = createContentHarness({
    criteria: [
      { name: 'criteria[0][field]', value: '12' },
      { name: 'criteria[0][searchtype]', value: 'equals' },
      { name: 'criteria[0][value]', value: '' },
    ],
    session: { glpiPlanejadorNaListaNovo: '1' },
  });

  await h.runTick();
  assert.equal(h.store.data.lastMessage, undefined);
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

  // Trigger 3 forced runs where Actions button is missing (pre-send failure)
  for (let i = 0; i < 6; i++) {
    await h.runNow();
  }
  assert.equal(h.sessionData.glpiPlanejadorTentativas, undefined);
  assert.equal(rowCb.checked, false);
  assert.match(h.store.data.lastMessage, /botão Ações/);
  assert.equal(h.store.data.lastLogs.length, 5);
});

test('popup.js preserves active secs input and keeps wrong-tab run error local', async () => {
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
  // History must be rendered and visible when >1 entries exist
  assert.equal(elements.historyBox.hidden, false);
  assert.equal(elements.history.children.length, 2);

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
