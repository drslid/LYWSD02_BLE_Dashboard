'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
const initialization = '  initialize();\n})();';
assert.equal(source.split(initialization).length, 2, 'Expected exactly one app initialization entry point');

function createNode() {
  const classes = new Set();
  return {
    textContent: '', value: '24', checked: false, disabled: false, hidden: false,
    dataset: {}, style: {},
    classList: {
      add(name) { classes.add(name); },
      remove(name) { classes.delete(name); },
      contains(name) { return classes.has(name); },
      toggle(name, enabled) { if (enabled) classes.add(name); else classes.delete(name); }
    },
    querySelector() { return { textContent: '' }; },
    querySelectorAll() { return []; },
    replaceChildren() {}, removeAttribute() {}, addEventListener() {}
  };
}

function setup(t, { fakeTimers = false, clockMode = '24', protocols } = {}) {
  const nodes = new Map();
  const storage = new Map();
  const timers = new Set();
  const scheduled = new Map();
  let nextTimer = 0;
  t.after(() => timers.forEach(clearTimeout));
  const context = {
    Date, Map, Set, Object, String, Number, Math, Uint8Array, ArrayBuffer, DataView, Promise, Intl, URL,
    document: {
      getElementById(id) {
        if (!nodes.has(id)) nodes.set(id, createNode());
        return nodes.get(id);
      },
      querySelector(selector) { return { value: selector.includes('clockMode') ? clockMode : '24' }; },
      querySelectorAll() { return []; }
    },
    navigator: {
      bluetooth: { async requestDevice() { throw Object.assign(new Error('Cancelled'), { name: 'NotFoundError' }); } }
    },
    localStorage: {
      getItem(key) { return storage.get(key) ?? null; },
      setItem(key, value) { storage.set(key, value); }
    },
    window: { BLE_DEVICES: protocols },
    setTimeout(callback, delay) {
      if (fakeTimers) {
        const timer = ++nextTimer;
        scheduled.set(timer, { callback, delay });
        return timer;
      }
      const timer = setTimeout(callback, delay);
      timers.add(timer);
      return timer;
    },
    clearTimeout(timer) {
      if (fakeTimers) scheduled.delete(timer);
      else {
        timers.delete(timer);
        clearTimeout(timer);
      }
    }
  };
  for (const file of ['dashboard-storage.js', 'history-chart.js', 'dashboard-view.js', 'dashboard-connection.js']) {
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), context);
  }
  // Keep the production connection logic; replace unrelated rendering and automatic startup.
  vm.runInNewContext(source.replace(initialization, `
    renderDeviceHistory = () => {};
    renderDeviceIdentity = () => {};
    refreshIcons = () => {};
    const auditLogs = [];
    log = (message, type = 'info') => auditLogs.push({ message, type });
    readInitialValues = async () => {};
    const auditRefreshGrantedDevices = refreshGrantedDevices;
    refreshGrantedDevices = async () => {};
    globalThis.audit = {
      state, elements, connectToDevice, chooseDevice, cancelConnection, setConnectionControls, handleMeasurement,
      loadHistory, disconnectManually, disconnectOnPageHide, readDeviceTime, readBattery, syncTime, collectHistory,
      refreshGrantedDevices: auditRefreshGrantedDevices, logs: auditLogs
    };
  })();`), context);
  assert.ok(context.audit, 'The app harness must be initialized');
  return {
    ...context.audit, storage, bluetooth: context.navigator.bluetooth,
    // Copy into this realm so deepEqual does not compare the vm's Array prototype.
    get logs() { return Array.from(context.audit.logs, ({ type, message }) => `${type}:${message}`); },
    scheduler: {
      get pending() { return scheduled.size; },
      runNext() {
        const entry = scheduled.entries().next().value;
        assert.ok(entry, 'Expected a scheduled timer');
        const [timer, { callback, delay }] = entry;
        scheduled.delete(timer);
        callback();
        return delay;
      }
    }
  };
}

function device(id) {
  const data = { addEventListener() {}, removeEventListener() {}, async startNotifications() {} };
  const service = { async getCharacteristic() { return data; } };
  const dev = {
    id, name: 'LYWSD02', addEventListener() {}, removeEventListener() {},
    gatt: {
      connected: true, disconnects: 0,
      disconnect() { this.connected = false; this.disconnects += 1; },
      async connect() { this.connected = true; return this; },
      async getPrimaryService() { return service; }
    }
  };
  return { dev, data, service };
}

// The plain LYWSD02 time characteristic only accepts its 5-byte value; the LYWSD02MMC also accepts the 7-byte 12/24 h command.
function clockCharacteristic({ acceptsClockFormat }) {
  const writes = [];
  let stored = new Uint8Array(5);
  return {
    writes,
    async writeValueWithResponse(value) {
      const bytes = (ArrayBuffer.isView(value) ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength) : new Uint8Array(value)).slice();
      writes.push(bytes);
      if (bytes.length === 5) stored = bytes;
      else if (!acceptsClockFormat) throw Object.assign(new Error('GATT Error: invalid attribute length.'), { name: 'InvalidModificationError' });
    },
    async readValue() { return new DataView(stored.slice().buffer); }
  };
}

function install(app, sensor) {
  Object.assign(app.state, {
    device: sensor.dev, service: sensor.service, dataCharacteristic: sensor.data,
    isConnected: true, bluetoothUsable: true
  });
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

async function ticks(count = 8) {
  while (count-- > 0) await Promise.resolve();
}

test('the Bluetooth chooser offers both clock families and connects an MHO-C303', async (t) => {
  const app = setup(t);
  const sensor = device('mho');
  sensor.dev.name = 'MHO-C303';
  app.state.bluetoothUsable = true;
  app.bluetooth.requestDevice = async (options) => {
    const filters = Array.from(options.filters);
    assert.deepEqual(filters.filter((f) => f.namePrefix).map((f) => f.namePrefix), ['LYWSD02', 'MHO-C303']);
    const mfr = filters.filter((f) => f.manufacturerData).map((f) => f.manufacturerData[0]);
    assert.equal(mfr.length, 4);
    assert.deepEqual(mfr.map((entry) => entry.companyIdentifier), [0x038f, 0x038f, 0x038f, 0x038f]);
    assert.deepEqual(
      mfr.map((entry) => entry.dataPrefix[2] | (entry.dataPrefix[3] << 8)),
      [0x045b, 0x16e4, 0x2542, 0x06d3]
    );
    assert.ok(mfr.every((entry) => Array.from(entry.mask).join(',') === '0,0,255,255'));
    assert.ok(options.optionalServices.includes('ebe0ccb0-7a0a-4b0c-8a1a-6ff2997da3a6'));
    assert.ok(options.optionalServices.includes('0000180a-0000-1000-8000-00805f9b34fb'));
    return sensor.dev;
  };

  await app.chooseDevice();

  assert.equal(app.state.device, sensor.dev);
  assert.equal(app.state.isConnected, true);
  assert.equal(app.state.deviceHistory.mho.name, 'MHO-C303');
});

test('granted MHO-C303 and LYWSD02MMC clocks remain available for direct reconnection', async (t) => {
  const app = setup(t);
  app.state.bluetoothUsable = true;
  const sensors = ['LYWSD02', 'LYWSD02MMC', 'MHO-C303', 'MHO-C303 extra', 'Other'].map((name, index) => {
    const sensor = device(String(index));
    sensor.dev.name = name;
    return sensor.dev;
  });
  app.bluetooth.getDevices = async () => sensors;

  await app.refreshGrantedDevices();

  assert.deepEqual(Array.from(app.state.grantedDevices.values(), ({ name }) => name),
    ['LYWSD02', 'LYWSD02MMC', 'MHO-C303', 'MHO-C303 extra']);
  await app.connectToDevice(app.state.grantedDevices.get('2'), 'history');
  assert.equal(app.state.device.name, 'MHO-C303');
  assert.equal(app.state.isConnected, true);
});

test('switching sensors disconnects the previous GATT device', async (t) => {
  const app = setup(t);
  const old = device('old');
  const next = device('next');
  install(app, old);

  await app.connectToDevice(next.dev);

  assert.equal(old.dev.gatt.disconnects, 1);
  assert.equal(app.state.device, next.dev);
  assert.equal(app.state.isConnected, true);
});

test('cancelling the history chooser preserves the current connected status', async (t) => {
  const app = setup(t);
  const old = device('old');
  install(app, old);
  app.elements.status.dataset.state = 'connected';

  await app.chooseDevice('next');

  assert.equal(app.state.isConnected, true);
  assert.equal(app.elements.status.dataset.state, 'connected');
  assert.equal(old.dev.gatt.disconnects, 0);
});

test('a stale measurement notification cannot replace the current sensor readings', (t) => {
  const app = setup(t);
  const current = device('current');
  const stale = device('stale');
  install(app, current);
  Object.assign(app.state, { lastTemperatureC: 20, measurements: 4 });
  stale.data.value = new DataView(new Uint8Array([196, 9, 75]).buffer);

  app.handleMeasurement({ target: stale.data });

  assert.equal(app.state.lastTemperatureC, 20);
  assert.equal(app.state.measurements, 4);
});

test('a late battery read cannot update another sensor', async (t) => {
  const app = setup(t);
  const old = device('old');
  const next = device('next');
  const reading = deferred();
  old.service.getCharacteristic = async () => ({ readValue: () => reading.promise });
  install(app, old);
  const pending = app.readBattery();
  await ticks();

  await app.connectToDevice(next.dev);
  reading.resolve(new DataView(new Uint8Array([87]).buffer));
  await pending;

  assert.equal(app.state.lastBattery, null);
  assert.equal(app.elements.battery.textContent, '--');
});

test('a late clock read cannot update another sensor', async (t) => {
  const app = setup(t);
  const old = device('old');
  const next = device('next');
  const reading = deferred();
  old.service.getCharacteristic = async () => ({ readValue: () => reading.promise });
  install(app, old);
  const pending = app.readDeviceTime();
  await ticks();

  await app.connectToDevice(next.dev);
  const payload = new DataView(new ArrayBuffer(5));
  payload.setUint32(0, Math.floor(Date.now() / 1000), true);
  reading.resolve(payload);
  await pending;

  assert.equal(app.state.clockDrift, null);
  assert.equal(app.elements.deviceTime.textContent, '--:--');
});

test('a late history count cannot reset another sensor history or loading state', async (t) => {
  const app = setup(t);
  const old = device('old');
  const next = device('next');
  const reading = deferred();
  old.service.getCharacteristic = async () => ({ readValue: () => reading.promise });
  install(app, old);
  const pending = app.loadHistory();
  await ticks();

  await app.connectToDevice(next.dev);
  app.state.historyRecords = [{ index: 999 }];
  app.state.historyLoading = true;
  app.elements.historyStatus.textContent = 'new sensor reading';
  reading.resolve(new DataView(new ArrayBuffer(8)));
  await pending;

  assert.equal(app.state.historyRecords[0].index, 999);
  assert.equal(app.state.historyLoading, true);
  assert.equal(app.elements.historyStatus.textContent, 'new sensor reading');
});

test('disconnect cancels history collection and clears its listener', { timeout: 1000 }, async (t) => {
  const app = setup(t);
  const old = device('old');
  const listeners = new Set();
  install(app, old);
  const characteristic = {
    addEventListener(_, callback) { listeners.add(callback); },
    removeEventListener(_, callback) { listeners.delete(callback); },
    async startNotifications() {}, async stopNotifications() {}
  };
  const pending = app.collectHistory(characteristic, 24, {
    run: app.state.connectionRun, device: old.dev, service: old.service
  });
  await ticks();
  assert.equal(listeners.size, 1);

  app.disconnectManually();
  const records = await pending;

  assert.equal(records.length, 0);
  assert.equal(listeners.size, 0);
  assert.equal(app.state.cancelHistoryCollection, null);
});

test('switching sensors during clock sync stops follow-up writes and clears the spinner', async (t) => {
  const app = setup(t);
  const old = device('old');
  const next = device('next');
  const writing = deferred();
  let writes = 0;
  old.service.getCharacteristic = async () => ({
    writeValueWithResponse() { writes += 1; return writing.promise; }
  });
  install(app, old);
  const pending = app.syncTime();
  await ticks();
  assert.equal(writes, 1);
  assert.equal(app.elements.syncBtn.classList.contains('is-loading'), true);

  await app.connectToDevice(next.dev);
  writing.resolve();
  await pending;

  assert.equal(writes, 1);
  assert.equal(app.state.deviceTimezoneMinutes, null);
  assert.equal(app.elements.syncBtn.classList.contains('is-loading'), false);
});

for (const clockMode of ['24', '12']) {
  test(`clock sync succeeds when a plain LYWSD02 rejects the ${clockMode} h format command`, { timeout: 2000 }, async (t) => {
    const app = setup(t, { clockMode });
    const sensor = device('plain');
    const clock = clockCharacteristic({ acceptsClockFormat: false });
    sensor.service.getCharacteristic = async () => clock;
    install(app, sensor);
    app.elements.timezone.value = '120';
    app.elements.offsetMinutes.value = '0';

    await app.syncTime();

    assert.deepEqual(clock.writes.map((bytes) => bytes.length), [5, 7]);
    assert.equal(new DataView(clock.writes[0].buffer).getInt8(4), 2);
    assert.equal(app.state.deviceTimezoneMinutes, 120);
    assert.ok(Math.abs(app.state.clockDrift) <= 2, 'The device time is read back after the sync');
    assert.deepEqual(app.logs, [
      'success:log.timeSyncedNoFormat',
      ...(clockMode === '12' ? ['warning:log.clockFormatUnsupported'] : [])
    ]);
    assert.equal(app.elements.syncBtn.classList.contains('is-loading'), false);
    assert.equal(app.elements.syncBtn.disabled, false);
  });
}

test('clock sync applies the 12 h format on sensors that accept it', { timeout: 2000 }, async (t) => {
  const app = setup(t, { clockMode: '12' });
  const sensor = device('mmc');
  const clock = clockCharacteristic({ acceptsClockFormat: true });
  sensor.service.getCharacteristic = async () => clock;
  install(app, sensor);
  app.elements.timezone.value = '120';

  await app.syncTime();

  assert.deepEqual(clock.writes.map((bytes) => bytes.length), [5, 7]);
  assert.equal(clock.writes[1][6], 0xaa);
  assert.deepEqual(app.logs, ['success:log.timeSynced']);
});

test('a rejected time write still reports the clock sync failure', async (t) => {
  const app = setup(t);
  const sensor = device('failing');
  let writes = 0;
  sensor.service.getCharacteristic = async () => ({
    async writeValueWithResponse() { writes += 1; throw Object.assign(new Error('Write failed'), { name: 'NetworkError' }); }
  });
  install(app, sensor);

  await app.syncTime();

  assert.equal(writes, 1);
  assert.equal(app.state.deviceTimezoneMinutes, null);
  assert.deepEqual(app.logs, ['error:log.timeSyncFailed']);
});

test('reconnecting the same sensor rejects reads from its previous connection', async (t) => {
  const app = setup(t);
  const sensor = device('same');
  const reading = deferred();
  sensor.service.getCharacteristic = async () => ({ readValue: () => reading.promise });
  install(app, sensor);
  const pending = app.readBattery();
  await ticks();

  app.disconnectManually();
  sensor.service.getCharacteristic = async () => sensor.data;
  await app.connectToDevice(sensor.dev);
  app.state.lastBattery = 55;
  reading.resolve(new DataView(new Uint8Array([87]).buffer));
  await pending;

  assert.equal(app.state.isConnected, true);
  assert.equal(app.state.lastBattery, 55);
});

for (const action of ['disconnect', 'switch']) {
  test(`a short session saves the latest readings before ${action}`, async (t) => {
    const app = setup(t);
    const old = device('old');
    install(app, old);
    app.state.deviceHistory.old = { id: 'old', name: 'LYWSD02', alias: 'Bedroom', connections: 1 };
    Object.assign(app.state, {
      lastPersistedAt: Date.now(), lastTemperatureC: 22.5, lastHumidity: 54, lastBattery: 88
    });

    if (action === 'disconnect') app.disconnectManually();
    else await app.connectToDevice(device('next').dev);

    const saved = JSON.parse(app.storage.get('lywsd02-device-history-v1') || '{}').old;
    assert.ok(saved, 'The completed session should be persisted');
    assert.equal(saved.lastTemperatureC, 22.5);
    assert.equal(saved.lastHumidity, 54);
    assert.equal(saved.lastBattery, 88);
  });
}

test('the main button remains enabled and offers cancellation during a connection', (t) => {
  const app = setup(t);
  Object.assign(app.state, { bluetoothUsable: true, isConnecting: true });

  app.setConnectionControls();

  assert.equal(app.elements.connectBtn.disabled, false);
  assert.equal(app.elements.connectBtnLabel.textContent, 'button.cancelConnection');

  app.state.bluetoothUsable = false;
  app.setConnectionControls();
  assert.equal(app.elements.connectBtn.disabled, false, 'Cancellation remains available if the adapter becomes unavailable');
});

test('cancellation immediately releases controls and disconnects a late GATT connection', async (t) => {
  const app = setup(t);
  const sensor = device('pending');
  const connecting = deferred();
  let attempts = 0;
  app.state.bluetoothUsable = true;
  app.elements.autoRetry.checked = true;
  sensor.dev.gatt.connected = false;
  sensor.dev.gatt.connect = () => { attempts += 1; return connecting.promise; };
  const pending = app.connectToDevice(sensor.dev);
  await ticks();

  app.cancelConnection();

  assert.equal(app.state.isConnecting, false);
  assert.equal(app.state.isConnected, false);
  assert.equal(app.elements.connectBtn.disabled, false);
  assert.equal(app.elements.connectBtnLabel.textContent, 'connection.detect');
  assert.equal(app.elements.status.dataset.state, 'disconnected');
  sensor.dev.gatt.connected = true;
  connecting.resolve(sensor.dev.gatt);
  assert.equal(await pending, false);
  assert.equal(sensor.dev.gatt.connected, false);
  assert.equal(app.state.isConnected, false);
  assert.equal(app.state.service, null);
  assert.equal(attempts, 1);
});

for (const reuseSensor of [false, true]) {
  for (const outcome of ['resolve', 'reject']) {
    test(`a cancelled GATT ${outcome} cannot disturb a new connection to ${reuseSensor ? 'the same' : 'another'} sensor`, async (t) => {
      const app = setup(t);
      const old = device('old');
      const next = reuseSensor ? old : device('next');
      const connecting = deferred();
      app.state.bluetoothUsable = true;
      old.dev.gatt.connected = false;
      old.dev.gatt.connect = () => connecting.promise;
      const pending = app.connectToDevice(old.dev);
      await ticks();
      app.cancelConnection();
      old.dev.gatt.connect = async function () { this.connected = true; return this; };
      assert.equal(await app.connectToDevice(next.dev), true);
      const currentRun = app.state.connectionRun;
      const currentDisconnects = next.dev.gatt.disconnects;

      if (outcome === 'resolve') {
        old.dev.gatt.connected = true;
        connecting.resolve(old.dev.gatt);
      } else {
        connecting.reject(Object.assign(new Error('Late GATT failure'), { name: 'NetworkError' }));
      }
      assert.equal(await pending, false);

      assert.equal(app.state.device, next.dev);
      assert.equal(app.state.service, next.service);
      assert.equal(app.state.connectionRun, currentRun);
      assert.equal(app.state.isConnected, true);
      assert.equal(app.state.isConnecting, false);
      assert.equal(next.dev.gatt.connected, true);
      assert.equal(next.dev.gatt.disconnects, currentDisconnects);
      assert.equal(app.elements.status.dataset.state, 'connected');
    });
  }
}

for (const stage of ['service discovery', 'characteristic discovery', 'notifications']) {
  test(`cancellation during ${stage} ignores late setup and cleans the old listener`, { timeout: 1000 }, async (t) => {
    const app = setup(t);
    const old = device('old');
    const next = device('next');
    const operation = deferred();
    const stageStarted = deferred();
    const listeners = new Set();
    old.data.addEventListener = (_, listener) => listeners.add(listener);
    old.data.removeEventListener = (_, listener) => listeners.delete(listener);
    const pause = () => { stageStarted.resolve(); return operation.promise; };
    if (stage === 'service discovery') old.dev.gatt.getPrimaryService = pause;
    else if (stage === 'characteristic discovery') old.service.getCharacteristic = pause;
    else old.data.startNotifications = pause;
    const pending = app.connectToDevice(old.dev);
    await stageStarted.promise;

    app.cancelConnection();
    assert.equal(app.state.isConnecting, false);
    assert.equal(await app.connectToDevice(next.dev), true);
    operation.resolve(stage === 'service discovery' ? old.service : old.data);
    assert.equal(await pending, false);

    assert.equal(listeners.size, 0);
    assert.equal(old.dev.gatt.connected, false);
    assert.equal(app.state.device, next.dev);
    assert.equal(app.state.dataCharacteristic, next.data);
    assert.equal(app.state.service, next.service);
    assert.equal(app.state.isConnected, true);
  });
}

test('late notification setup cannot remove the listener of a new connection to the same sensor', { timeout: 1000 }, async (t) => {
  const app = setup(t);
  const sensor = device('same');
  const starting = deferred();
  const stageStarted = deferred();
  const listeners = new Set();
  sensor.data.addEventListener = (_, listener) => listeners.add(listener);
  sensor.data.removeEventListener = (_, listener) => listeners.delete(listener);
  sensor.data.startNotifications = () => { stageStarted.resolve(); return starting.promise; };
  const pending = app.connectToDevice(sensor.dev);
  await stageStarted.promise;
  assert.equal(listeners.size, 1);

  app.cancelConnection();
  assert.equal(listeners.size, 0);
  sensor.data.startNotifications = async () => {};
  assert.equal(await app.connectToDevice(sensor.dev), true);
  starting.resolve(sensor.data);
  assert.equal(await pending, false);

  assert.equal(listeners.size, 1);
  sensor.data.value = new DataView(new Uint8Array([196, 9, 75]).buffer);
  for (const listener of listeners) listener({ target: sensor.data });
  assert.equal(app.state.lastTemperatureC, 25);
  assert.equal(app.state.lastHumidity, 75);
  assert.equal(app.state.isConnected, true);
});

test('cancellation clears the retry timer and completes the pending attempt', { timeout: 1000 }, async (t) => {
  const app = setup(t, { fakeTimers: true });
  const sensor = device('retry');
  let attempts = 0;
  app.state.bluetoothUsable = true;
  app.elements.autoRetry.checked = true;
  sensor.dev.gatt.connected = false;
  sensor.dev.gatt.connect = async () => {
    attempts += 1;
    throw Object.assign(new Error('Unavailable'), { name: 'NetworkError' });
  };
  const pending = app.connectToDevice(sensor.dev);
  await ticks();
  assert.equal(attempts, 1);
  assert.equal(app.scheduler.pending, 1);

  app.cancelConnection();

  assert.equal(app.scheduler.pending, 0);
  assert.equal(await pending, false);
  assert.equal(attempts, 1);
  assert.equal(app.state.isConnecting, false);
  assert.equal(app.elements.connectBtn.disabled, false);
});

test('disabling automatic retry during its delay stops further attempts immediately', { timeout: 1000 }, async (t) => {
  const app = setup(t, { fakeTimers: true });
  const sensor = device('retry-disabled');
  let attempts = 0;
  app.state.bluetoothUsable = true;
  app.elements.autoRetry.checked = true;
  sensor.dev.gatt.connected = false;
  sensor.dev.gatt.connect = async () => {
    attempts += 1;
    throw Object.assign(new Error('Unavailable'), { name: 'NetworkError' });
  };
  const pending = app.connectToDevice(sensor.dev);
  await ticks(20);
  assert.equal(attempts, 1);
  assert.equal(app.scheduler.pending, 1);
  assert.equal(typeof app.state.connectionTask?.wakeRetry, 'function');

  app.elements.autoRetry.checked = false;
  app.state.connectionTask.wakeRetry();

  assert.equal(await pending, false);
  assert.equal(app.scheduler.pending, 0);
  assert.equal(attempts, 1);
  assert.equal(app.state.isConnecting, false);
  assert.equal(app.elements.connectBtn.disabled, false);
  assert.equal(app.elements.status.dataset.state, 'disconnected');
});

for (const autoRetry of [true, false]) {
  test(`connection failure attempts ${autoRetry ? 'ten times with nine bounded delays' : 'once when automatic retry is disabled'}`, { timeout: 1000 }, async (t) => {
    const app = setup(t, { fakeTimers: true });
    const sensor = device('unavailable');
    let attempts = 0;
    let finished = false;
    app.state.bluetoothUsable = true;
    app.elements.autoRetry.checked = autoRetry;
    sensor.dev.gatt.connected = false;
    sensor.dev.gatt.connect = async () => {
      attempts += 1;
      throw Object.assign(new Error('Unavailable'), { name: 'NetworkError' });
    };
    const pending = app.connectToDevice(sensor.dev).then((result) => { finished = true; return result; });
    const delays = [];
    for (let index = 0; index < 20 && !finished; index += 1) {
      await ticks(20);
      if (app.scheduler.pending) delays.push(app.scheduler.runNext());
    }
    await ticks(20);

    assert.equal(finished, true, 'The retry sequence must finish without an extra timer');
    assert.equal(await pending, false);
    assert.equal(attempts, autoRetry ? 10 : 1);
    assert.equal(delays.length, autoRetry ? 9 : 0);
    assert.ok(delays.every((delay) => Number.isFinite(delay) && delay > 0 && delay <= 30000));
    assert.equal(app.scheduler.pending, 0);
    assert.equal(app.state.isConnecting, false);
    assert.equal(app.elements.connectBtn.disabled, false);
    assert.equal(app.elements.status.dataset.state, 'disconnected');
  });
}

test('cancelling device selection ignores a device chosen after cancellation', async (t) => {
  const app = setup(t);
  const sensor = device('late-selection');
  const selection = deferred();
  let attempts = 0;
  app.state.bluetoothUsable = true;
  app.bluetooth.requestDevice = () => selection.promise;
  sensor.dev.gatt.connected = false;
  sensor.dev.gatt.connect = async function () { attempts += 1; this.connected = true; return this; };
  const pending = app.chooseDevice();
  await ticks();
  assert.equal(app.state.isConnecting, true);

  app.cancelConnection();
  assert.equal(app.state.isConnecting, false);
  assert.equal(app.elements.connectBtn.disabled, false);
  selection.resolve(sensor.dev);
  await pending;

  assert.equal(attempts, 0);
  assert.equal(app.state.device, null);
  assert.equal(app.state.isConnected, false);
  assert.equal(app.elements.status.dataset.state, 'disconnected');
});

test('explicitly cancelling the history chooser preserves the current connection and readings', { timeout: 1000 }, async (t) => {
  const app = setup(t);
  const old = device('connected');
  const next = device('late-selection');
  const selection = deferred();
  install(app, old);
  Object.assign(app.state, { lastTemperatureC: 21.5, lastHumidity: 49, measurements: 6 });
  const currentRun = app.state.connectionRun;
  app.bluetooth.requestDevice = () => selection.promise;
  const pending = app.chooseDevice('late-selection');
  await ticks();

  app.cancelConnection();
  await pending;

  assert.equal(app.state.isConnecting, false);
  assert.equal(app.state.isConnected, true);
  assert.equal(app.state.device, old.dev);
  assert.equal(app.state.service, old.service);
  assert.equal(app.state.connectionRun, currentRun);
  assert.equal(old.dev.gatt.connected, true);
  assert.equal(old.dev.gatt.disconnects, 0);
  assert.equal(app.state.lastTemperatureC, 21.5);
  assert.equal(app.state.lastHumidity, 49);
  assert.equal(app.state.measurements, 6);
  assert.equal(app.elements.connectBtn.disabled, false);
  assert.equal(app.elements.connectBtnLabel.textContent, 'button.disconnect');
  assert.equal(app.elements.status.dataset.state, 'connected');

  selection.resolve(next.dev);
  await ticks(20);
  assert.equal(app.state.device, old.dev);
  assert.equal(app.state.isConnected, true);
});

for (const outcome of ['resolve', 'reject']) {
  test(`a cancelled chooser ${outcome} cannot reset a newer selection`, async (t) => {
    const app = setup(t);
    const old = device('old-selection');
    const next = device('next-selection');
    const firstSelection = deferred();
    const secondSelection = deferred();
    app.state.bluetoothUsable = true;
    app.bluetooth.requestDevice = () => firstSelection.promise;
    const first = app.chooseDevice();
    await ticks();
    app.cancelConnection();
    app.bluetooth.requestDevice = () => secondSelection.promise;
    const second = app.chooseDevice();
    await ticks();

    if (outcome === 'resolve') firstSelection.resolve(old.dev);
    else firstSelection.reject(Object.assign(new Error('Dismissed'), { name: 'NotFoundError' }));
    await first;

    assert.equal(app.state.isConnecting, true);
    assert.equal(app.state.device, null);
    assert.equal(app.elements.status.dataset.state, 'connecting');
    assert.equal(app.elements.connectBtn.disabled, false);
    assert.equal(app.elements.connectBtnLabel.textContent, 'button.cancelConnection');
    secondSelection.resolve(next.dev);
    await second;
    assert.equal(app.state.device, next.dev);
    assert.equal(app.state.isConnected, true);
  });
}

test('an explicit experimental profile connects through its adapter and persists the profile without a token', async (t) => {
  let closes = 0;
  class Adapter {
    constructor() { this.service = {}; this.capabilities = { time: true, unit: true, format: false, history: true }; }
    async open() {}
    close() { closes++; }
  }
  const app = setup(t, { protocols: { Pvvx: Adapter } });
  const sensor = device('pvvx'); sensor.dev.name = 'ATC_TEST';
  app.elements.deviceProfile.value = 'pvvx';
  app.elements.pairingToken.value = 'do-not-store-this';
  await app.connectToDevice(sensor.dev);
  assert.equal(app.state.isConnected, true);
  assert.equal(app.state.protocolKind, 'pvvx');
  assert.equal(app.state.deviceHistory.pvvx.profile, 'pvvx');
  assert.doesNotMatch(JSON.stringify(Array.from(app.storage.values())), /do-not-store-this/);
  app.disconnectManually();
  assert.equal(closes, 1);
});

test('cancellation while a new protocol identifies a device releases controls and ignores a late identification', async (t) => {
  const pending = deferred(); let closes = 0;
  class Adapter {
    constructor() { this.service = {}; this.capabilities = { time: true, unit: true, format: false, history: true }; }
    async open() { await pending.promise; }
    close() { closes++; }
  }
  const app = setup(t, { protocols: { Pvvx: Adapter } });
  app.elements.deviceProfile.value = 'pvvx';
  const sensor = device('pvvx');
  const connecting = app.connectToDevice(sensor.dev);
  await ticks(); app.cancelConnection();
  assert.equal(await connecting, false);
  assert.equal(closes, 1);
  assert.equal(app.state.isConnecting, false);
  pending.resolve(); await ticks();
  assert.equal(app.state.isConnected, false);
  assert.equal(app.state.service, null);
});

test('a sensor-only profile refreshes measurements and cannot write the clock, unit or history', async (t) => {
  const app = setup(t); const sensor = device('sensor'); install(app, sensor);
  let refreshes = 0;
  app.state.adapter = { capabilities: { time: false, unit: false, format: false, history: false }, async refresh() { refreshes++; } };
  app.state.protocolKind = 'flowercare';
  app.setConnectionControls();
  assert.equal(app.elements.unitBtn.disabled, true);
  assert.equal(app.elements.loadHistoryBtn.disabled, true);
  assert.equal(app.elements.refreshTimeBtn.disabled, true);
  assert.equal(app.elements.timezone.disabled, true);
  assert.equal(app.elements.syncBtn.disabled, false);
  await app.syncTime(false);
  assert.equal(refreshes, 1);
});

test('disconnectOnPageHide persists snapshot, stops notifications and disconnects GATT without retrying', async (t) => {
  const app = setup(t);
  const sensor = device('pagehide-connected');
  let stopped = 0;
  sensor.data.stopNotifications = async () => { stopped += 1; };
  app.elements.autoRetry.checked = true;
  await app.connectToDevice(sensor.dev);
  app.state.lastTemperatureC = 13.19;
  app.state.lastHumidity = 58;
  app.state.lastBattery = 100;

  app.disconnectOnPageHide();

  assert.equal(app.state.isConnected, false);
  assert.equal(app.state.manualDisconnect, true);
  assert.equal(stopped, 1);
  assert.equal(sensor.dev.gatt.disconnects, 1);
  assert.equal(sensor.dev.gatt.connected, false);
  assert.equal(app.state.deviceHistory['pagehide-connected'].lastTemperatureC, 13.19);
});

test('disconnectOnPageHide cancels an in-flight connection and disconnects GATT', async (t) => {
  const app = setup(t);
  const sensor = device('pagehide-connecting');
  const pendingConnect = deferred();
  const started = deferred();
  sensor.dev.gatt.connected = false;
  sensor.dev.gatt.connect = () => { started.resolve(); return pendingConnect.promise; };

  const connecting = app.connectToDevice(sensor.dev);
  await started.promise;
  app.disconnectOnPageHide();

  assert.equal(app.state.isConnecting, false);
  assert.equal(sensor.dev.gatt.disconnects, 1);
  assert.equal(await connecting, false);
  pendingConnect.resolve(sensor.dev.gatt);
  await ticks();
  assert.equal(app.state.isConnected, false);
});

test('app pagehide listener delegates to disconnectOnPageHide', () => {
  assert.match(source, /window\.addEventListener\('pagehide',\s*\(\)\s*=>\s*\{\s*disconnectOnPageHide\(\);\s*\}\);/);
});

test('chooseDevice falls back to namePrefix filters when manufacturerData is unsupported', async (t) => {
  const app = setup(t);
  const sensor = device('legacy-browser');
  sensor.dev.name = 'LYWSD02MMC';
  app.state.bluetoothUsable = true;
  const calls = [];
  app.bluetooth.requestDevice = async (options) => {
    calls.push(options.filters);
    if (options.filters.some((f) => f.manufacturerData)) {
      throw new TypeError('manufacturerData filter not supported');
    }
    return sensor.dev;
  };

  await app.chooseDevice();

  assert.equal(calls.length, 2);
  assert.deepEqual(Array.from(calls[1], (f) => f.namePrefix), ['LYWSD02', 'MHO-C303']);
  assert.equal(app.state.isConnected, true);
  assert.equal(app.state.device, sensor.dev);
});

test('pagehide resets connection status and controls for a restored page', async (t) => {
  const app = setup(t);
  const sensor = device('pagehide-restored');
  app.state.bluetoothUsable = true;
  await app.connectToDevice(sensor.dev);
  assert.equal(app.elements.status.dataset.state, 'connected');
  app.disconnectOnPageHide();
  assert.equal(app.state.isConnected, false);
  assert.equal(app.elements.status.dataset.state, 'disconnected');
  assert.equal(app.elements.connectBtnLabel.textContent, 'connection.detect');
  assert.equal(app.elements.loadHistoryBtn.disabled, true);
});

function gattText(text) {
  const bytes = Uint8Array.from(text, (ch) => ch.charCodeAt(0));
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function makeHistoryService(frames) {
  const countBuf = new ArrayBuffer(8);
  const countView = new DataView(countBuf);
  countView.setUint32(0, frames.length, true);
  countView.setUint32(4, frames.length, true);
  const listeners = new Set();
  const historyChar = {
    addEventListener(_, listener) { listeners.add(listener); },
    removeEventListener(_, listener) { listeners.delete(listener); },
    async startNotifications() {
      for (const frame of frames) {
        queueMicrotask(() => {
          for (const listener of listeners) listener({ target: { value: frame } });
        });
      }
    },
    async stopNotifications() {}
  };
  return {
    async getCharacteristic(uuid) {
      if (uuid.includes('ccb9')) return { async readValue() { return countView; } };
      if (uuid.includes('ccba')) return { async writeValueWithResponse() {} };
      if (uuid.includes('ccbc')) return historyChar;
      return { addEventListener() {}, removeEventListener() {}, async startNotifications() {} };
    }
  };
}

function attachDeviceInfo(sensor, { model = '', firmware = '' } = {}) {
  const disService = {
    async getCharacteristic(uuid) {
      if (uuid.includes('2a24') && model) return { async readValue() { return gattText(`${model}\0`); } };
      if (uuid.includes('2a26') && firmware) return { async readValue() { return gattText(`${firmware}\0`); } };
      throw new Error('Characteristic not found');
    }
  };
  const originalGetPrimaryService = sensor.dev.gatt.getPrimaryService.bind(sensor.dev.gatt);
  sensor.dev.gatt.getPrimaryService = async (uuid) => (uuid && uuid.includes('180a') ? disService : originalGetPrimaryService(uuid));
}

function historyFrame(index, timestamp, maxRaw, maxHum, minRaw, minHum) {
  const buf = new ArrayBuffer(14);
  const view = new DataView(buf);
  view.setUint32(0, index, true);
  view.setUint32(4, timestamp, true);
  view.setInt16(8, maxRaw, true);
  view.setUint8(10, maxHum);
  view.setInt16(11, minRaw, true);
  view.setUint8(13, minHum);
  return view;
}

test('original LYWSD02 moved from cold to warm keeps hundredth-degree history scale', async (t) => {
  const app = setup(t);
  const sensor = device('orig-cold-to-warm');
  sensor.dev.name = 'LYWSD02';
  sensor.service = makeHistoryService([historyFrame(1, 1798540800, 230, 60, 210, 50)]);
  attachDeviceInfo(sensor, { model: 'LYWSD02', firmware: '1.1.2_0085' });
  install(app, sensor);
  app.state.lastTemperatureC = 22.4;
  await app.loadHistory();
  assert.equal(app.state.historyRecords[0].minTemperature, 2.1);
  assert.equal(app.state.historyRecords[0].maxTemperature, 2.3);
});

test('LYWSD02MMC decodes tenth-degree history below 2.5 C and without a live measurement', async (t) => {
  for (const liveTemp of [1.5, null]) {
    const app = setup(t);
    const sensor = device(`mmc-cold-${liveTemp}`);
    sensor.dev.name = 'LYWSD02MMC';
    sensor.service = makeHistoryService([historyFrame(1, 1798540800, 20, 60, 10, 50)]);
    attachDeviceInfo(sensor, { model: 'LYWSD02MMC', firmware: '2.0.1_0021' });
    install(app, sensor);
    app.state.lastTemperatureC = liveTemp;
    await app.loadHistory();
    assert.equal(app.state.historyRecords[0].minTemperature, 1);
    assert.equal(app.state.historyRecords[0].maxTemperature, 2);
  }
});

test('unnamed LYWSD02MMC identified via GATT Device Information uses tenth-degree history scale', async (t) => {
  const app = setup(t);
  const sensor = device('mmc-unnamed');
  sensor.dev.name = '';
  sensor.service = makeHistoryService([
    historyFrame(1, 1798537200, 148, 60, 129, 55),
    historyFrame(2, 1798540800, 153, 75, 131, 56)
  ]);
  attachDeviceInfo(sensor, { model: 'LYWSD02MMC', firmware: '2.0.1_0021' });
  install(app, sensor);
  app.state.lastTemperatureC = 13.19;
  await app.loadHistory();
  assert.equal(app.state.historyRecords[0].minTemperature, 13.1);
  assert.equal(app.state.historyRecords[0].maxTemperature, 15.3);
  assert.equal(app.state.historyRecords[1].minTemperature, 12.9);
  assert.equal(app.state.historyRecords[1].maxTemperature, 14.8);
});

test('MHO-C303 and legacy 1.x firmware preserve hundredth-degree history decoding', async (t) => {
  for (const [name, dis] of [
    ['MHO-C303', { model: 'MHO-C303', firmware: '1.0.0' }],
    ['LYWSD02MMC', { model: 'LYWSD02MMC', firmware: '1.1.2_0085' }]
  ]) {
    const app = setup(t);
    const sensor = device(`hundredths-${name}`);
    sensor.dev.name = name;
    sensor.service = makeHistoryService([historyFrame(1, 1798540800, 2350, 60, 2100, 45)]);
    attachDeviceInfo(sensor, dis);
    install(app, sensor);
    await app.loadHistory();
    assert.equal(app.state.historyRecords[0].minTemperature, 21);
    assert.equal(app.state.historyRecords[0].maxTemperature, 23.5);
  }
});

test('LYWSD02MMC refuses ambiguous history when Device Information is denied or firmware is unreadable', async (t) => {
  for (const mode of ['denied', 'missing-firmware']) {
    const app = setup(t);
    const sensor = device(`mmc-unverified-${mode}`);
    sensor.dev.name = 'LYWSD02MMC';
    let historySubscribed = false;
    const baseService = makeHistoryService([historyFrame(1, 1798540800, 2350, 60, 2100, 45)]);
    sensor.service = {
      async getCharacteristic(uuid) {
        if (uuid.includes('ccbc')) historySubscribed = true;
        return baseService.getCharacteristic(uuid);
      }
    };
    const originalGetPrimaryService = sensor.dev.gatt.getPrimaryService.bind(sensor.dev.gatt);
    if (mode === 'denied') {
      sensor.dev.gatt.getPrimaryService = async (uuid) => {
        if (uuid && uuid.includes('180a')) throw Object.assign(new Error('Origin is not allowed to access service'), { name: 'SecurityError' });
        return originalGetPrimaryService(uuid);
      };
    } else {
      attachDeviceInfo(sensor, { model: 'LYWSD02MMC', firmware: '' });
    }
    install(app, sensor);
    await app.loadHistory();
    assert.equal(historySubscribed, false);
    assert.deepEqual(Array.from(app.state.historyRecords), []);
    assert.ok(app.logs.some((entry) => entry.startsWith('warning:')));
    if (mode === 'denied') {
      assert.equal(app.elements.historyStatus.textContent, 'history.reselect');
    }
  }
});

test('previously verified LYWSD02MMC firmware is reused when Device Information is later unavailable', async (t) => {
  for (const [firmware, minRaw, maxRaw, expectedMin, expectedMax] of [
    ['1.1.2_0085', 2100, 2350, 21, 23.5],
    ['2.0.1_0021', 131, 153, 13.1, 15.3]
  ]) {
    const app = setup(t);
    const sensor = device(`mmc-cached-${firmware}`);
    sensor.dev.name = 'LYWSD02MMC';
    sensor.service = makeHistoryService([historyFrame(1, 1798540800, maxRaw, 60, minRaw, 45)]);
    attachDeviceInfo(sensor, { model: 'LYWSD02MMC', firmware });
    install(app, sensor);
    await app.loadHistory();
    assert.equal(app.state.historyRecords[0].minTemperature, expectedMin);
    assert.equal(app.state.historyRecords[0].maxTemperature, expectedMax);
    assert.equal(app.state.deviceHistory[sensor.dev.id].firmware, firmware);

    // Next read loses 0x180A access (e.g. SecurityError on reconnect), but persisted firmware remains valid.
    const originalGetPrimaryService = sensor.dev.gatt.getPrimaryService.bind(sensor.dev.gatt);
    sensor.dev.gatt.getPrimaryService = async (uuid) => {
      if (uuid && uuid.includes('180a')) throw Object.assign(new Error('Denied'), { name: 'SecurityError' });
      return originalGetPrimaryService(uuid);
    };
    app.state.historyRecords = [];
    await app.loadHistory();
    assert.equal(app.state.historyRecords[0].minTemperature, expectedMin);
    assert.equal(app.state.historyRecords[0].maxTemperature, expectedMax);
  }
});

test('an unrecognized Bluetooth name cannot establish the history scale', async (t) => {
  const app = setup(t);
  const sensor = device('unknown-clock');
  sensor.dev.name = 'Kitchen';
  sensor.service = makeHistoryService([historyFrame(1, 1798540800, 153, 60, 131, 45)]);
  install(app, sensor);
  await app.loadHistory();
  assert.equal(app.state.historyRecords.length, 0);
});
