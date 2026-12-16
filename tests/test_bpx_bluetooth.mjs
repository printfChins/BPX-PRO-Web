import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { writeBleCommand } from '../ble-write.mjs';
import { connectBpxBluetooth } from '../bpx/transport.mjs';
import { BPX_PRO_TARGET, OTA_SERVICE, OtaClient } from '../ota.mjs';
import { BPX_PARAMETERS, SETTINGS_SERVICE } from '../settings.mjs';
import { BpxUsbPort } from './helpers/bpx-usb-port.mjs';

const uuid = suffix => `c75700${suffix}-9040-4c7b-87b1-086ef858ace7`;
const text = value => new DataView(new TextEncoder().encode(value).buffer);

// First-generation V1.5.2 has 0011..0013 under OTA, and reports its version on 0005.
// V2.0.0 adds the model (0014) and version (0015) to the OTA service.
function bpx({ target, otaVersion, missing = new Error('Characteristic not found'), enumerate = true,
  subscribeError, version = 'V1.5.2', readError, legacyWrites = false } = {}) {
  const device = new EventTarget();
  device.name = 'BEYBLADE_TOOL01';
  const events = [];
  const status = new EventTarget();
  status.startNotifications = async () => {
    events.push('subscribe OTA');
    if (subscribeError) throw subscribeError;
    return status;
  };
  const write = legacyWrites ? 'writeValue' : 'writeValueWithResponse';
  const control = { async [write](packet) {
    const [op, id] = packet;
    events.push(`OTA ${op}`);
    const frame = new DataView(new ArrayBuffer(20));
    frame.setUint8(0, op);
    frame.setUint8(1, id);
    frame.setUint8(18, 6);
    frame.setUint8(19, 1);
    status.value = frame;
    status.dispatchEvent(new Event('characteristicvaluechanged'));
  } };
  const otaChars = { 11: control, 12: {}, 13: status };
  if (target !== undefined) otaChars[14] = { readValue: async () => text(target) };
  if (otaVersion !== undefined) otaChars[15] = { readValue: async () => {
    events.push('read OTA version');
    return text(otaVersion);
  } };
  const ota = {
    async getCharacteristic(id) {
      const key = id.slice(6, 8);
      events.push(`get ${key}`);
      if (!otaChars[key]) throw missing;
      return otaChars[key];
    },
  };
  if (enumerate) {
    ota.getCharacteristics = async () => Object.entries(otaChars).map(([suffix, item]) =>
      Object.assign(item, { uuid: uuid(suffix).toUpperCase() }));
  }
  const response = new EventTarget();
  response.startNotifications = async () => { events.push('subscribe settings'); return response; };
  const request = { async [write](packet) {
    events.push(`settings ${packet[2]}`);
    const frame = new DataView(new ArrayBuffer(20));
    // SAVE 直接回覆 SAVED，其他命令回覆 OK。
    const result = packet[2] === 3 ? 2 : 0;
    for (const [i, byte] of [0xc2, 1, packet[2], packet[3], result, packet[4]].entries()) frame.setUint8(i, byte);
    frame.setUint8(15, 30);
    response.value = frame;
    response.dispatchEvent(new Event('characteristicvaluechanged'));
  } };
  const settings = { async getCharacteristic(id) {
    if (id === uuid('05')) return { readValue: async () => {
      events.push('read version');
      if (readError) throw readError;
      return text(version);
    } };
    if (id === uuid('02')) return request;
    if (id === uuid('03')) return response;
    return { readValue: async () => new DataView(new ArrayBuffer(4)) };
  } };
  device.gatt = {
    connected: false,
    async connect() { events.push('connected'); this.connected = true; return this; },
    async getPrimaryService(id) {
      if (id === OTA_SERVICE) return ota;
      assert.equal(id, SETTINGS_SERVICE);
      return settings;
    },
    disconnect() {
      events.push('disconnected');
      this.connected = false;
      device.dispatchEvent(new Event('gattserverdisconnected'));
    },
  };
  return { device, events };
}

test('BPX V1.5.2 opens before discovery and never probes missing 0014 on a complete service', async () => {
  const { device, events } = bpx();
  const services = [];
  const getService = device.gatt.getPrimaryService;
  device.gatt.getPrimaryService = async id => { services.push(id); return getService(id); };
  const link = await connectBpxBluetooth(device);
  assert.equal(link.connected, true);
  assert.deepEqual(services, []);
  assert.equal(await link.readVersion(), 'V1.5.2');
  assert.deepEqual(services, [SETTINGS_SERVICE]);
  const client = await link.openOta();
  assert.equal(client.firmwareVersion, 'V1.5.2');
  assert.equal(client.connected, true);
  assert.deepEqual(events, ['connected', 'read version']);
  assert.equal((await client.info()).ready, true);
  assert.equal((await client.info()).ready, true);
  assert.deepEqual(events.slice(-3), ['subscribe OTA', 'OTA 1', 'OTA 1']);
  client.disconnect();
  assert.equal(client.connected, false);
});

test('BPX V2.0.0 is identified by its OTA model and version without the settings service', async () => {
  for (const enumerate of [true, false]) {
    const { device, events } = bpx({ target: 'BRD_BPX_OTA_IMAGE_V1_C3', otaVersion: 'V2.0.0', version: 'V2.0.0', enumerate });
    const services = [];
    const getService = device.gatt.getPrimaryService;
    device.gatt.getPrimaryService = async id => { services.push(id); return getService(id); };
    const link = await connectBpxBluetooth(device);
    const client = await link.openOta();
    assert.equal(client.firmwareVersion, 'V2.0.0');
    assert.equal(link.firmwareVersion, 'V2.0.0');
    assert.deepEqual(services, [OTA_SERVICE]);
    assert.ok(events.includes('read OTA version'));
    assert.ok(!events.includes('read version'));
  }
});

test('the PRO page names a first-generation BPX that reports its model', async () => {
  const { device, events } = bpx({ target: 'BRD_BPX_OTA_IMAGE_V1_C3', otaVersion: 'V2.0.0' });
  await assert.rejects(OtaClient.connect(device), /一代 BPX/);
  assert.ok(!events.some(event => event.startsWith('OTA ')));
});

test('an optional characteristic missing without DOMException still permits verified BPX', async () => {
  const { device } = bpx({ enumerate: false });
  const link = await connectBpxBluetooth(device);
  assert.equal((await link.openOta()).firmwareVersion, 'V1.5.2');
});

test('the PRO landing page has a direct link to the first-generation BLE page on mobile', async () => {
  const root = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  assert.match(root, /<a href="\.\/bpx\/\?v=[^"]+">一代 BPX 連線<\/a>/);
});

test('a bridge stub for listing characteristics falls back to direct model verification', async () => {
  for (const target of [undefined, BPX_PRO_TARGET]) {
    const { device, events } = bpx({ target });
    const service = await device.gatt.getPrimaryService(OTA_SERVICE);
    service.getCharacteristics = async () => { throw new Error('getCharacteristics is not implemented'); };
    const link = await connectBpxBluetooth(device);
    if (target) await assert.rejects(link.openOta(), /型號/);
    else assert.equal((await link.openOta()).firmwareVersion, 'V1.5.2');
    assert.equal(events.filter(event => event === 'get 14').length, 1);
    assert.equal(link.connected, true);
  }
});

test('OTA notification failure cannot tear down the verified BPX connection', async () => {
  const { device, events } = bpx({ enumerate: false, missing: new DOMException('missing', 'NotFoundError'),
    subscribeError: new DOMException('Subscription unavailable', 'NotSupportedError') });
  const link = await connectBpxBluetooth(device);
  const client = await link.openOta();
  await assert.rejects(client.info(), /Subscription unavailable/);
  assert.equal(client.connected, true);
  assert.ok(!events.some(event => event.startsWith('OTA ')));
  const config = await link.openSettings();
  assert.equal((await config.readSettings()).get(3), 30);
});

test('legacy BLE write API can read BPX settings and query OTA with matching replies', async () => {
  const { device, events } = bpx({ enumerate: false, missing: new DOMException('missing', 'NotFoundError'),
    legacyWrites: true });
  const link = await connectBpxBluetooth(device);
  const client = await link.openOta();
  assert.equal((await client.info()).ready, true);
  const config = await link.openSettings();
  assert.equal((await config.readSettings()).get(3), 30);
  assert.deepEqual(events.slice(-4), ['subscribe OTA', 'OTA 1', 'subscribe settings', 'settings 1']);
});

test('unverified identity blocks both writers without closing the physical connection', async () => {
  for (const options of [
    { target: BPX_PRO_TARGET }, { target: '' }, { version: 'unknown' },
    { enumerate: false, missing: new DOMException('Access denied', 'SecurityError') },
    { enumerate: false, missing: new DOMException('GATT lost', 'NetworkError') },
    { readError: new DOMException('Read failed', 'NetworkError') },
  ]) {
    const { device, events } = bpx(options);
    const link = await connectBpxBluetooth(device);
    await assert.rejects(link.openOta());
    await assert.rejects(link.openSettings());
    assert.equal(device.gatt.connected, true);
    assert.ok(!events.some(e => /^(?:OTA |settings |subscribe|disconnected)/.test(e)));
  }
});

test('a partial service list cannot hide an explicit PRO identity', async () => {
  const { device, events } = bpx({ target: BPX_PRO_TARGET });
  const service = await device.gatt.getPrimaryService(OTA_SERVICE);
  service.getCharacteristics = async () => [{ uuid: uuid('11') }];
  const link = await connectBpxBluetooth(device);
  await assert.rejects(link.openOta(), /型號/);
  assert.deepEqual(events, ['connected', 'get 14']);
});

test('a dropped link during version discovery is reported without a second disconnect', async () => {
  const { device, events } = bpx();
  const settings = await device.gatt.getPrimaryService(SETTINGS_SERVICE);
  settings.getCharacteristic = async () => ({ async readValue() {
    device.gatt.disconnect();
    throw new DOMException('Link lost', 'NetworkError');
  } });
  const link = await connectBpxBluetooth(device);
  await assert.rejects(link.readVersion(), /讀取 BPX 韌體版本.*NetworkError.*中斷/);
  assert.equal(events.filter(e => e === 'disconnected').length, 1);
});

test('a device already connected by the browser is reused, even if a second connect would fail', async () => {
  const { device, events } = bpx();
  device.gatt.connected = true;
  device.gatt.connect = async () => { throw new Error('Duplicate connection'); };
  const link = await connectBpxBluetooth(device);
  assert.equal(link.connected, true);
  assert.deepEqual(events, []);
});

test('a missing OTA service does not block compatible settings or force a disconnect', async () => {
  const { device, events } = bpx({ version: 'V1.5.2\0' });
  const settings = await device.gatt.getPrimaryService(SETTINGS_SERVICE);
  device.gatt.getPrimaryService = async id => {
    if (id === SETTINGS_SERVICE) return settings;
    throw new Error('Service not found');
  };
  const link = await connectBpxBluetooth(device);
  await assert.rejects(link.openOta(), /韌體更新服務/);
  const config = await link.openSettings();
  assert.equal((await config.readSettings()).get(3), 30);
  assert.ok(link.connected);
  assert.ok(!events.includes('disconnected'));
});

for (const [version, maxField] of [['V1.2', 4], ['V1.3', 4], ['V1.4', 4], ['V1.4.2', 4],
  ['V1.4.4', 9], ['V1.5.1', 9], ['V1.5.2', 11], ['V2.0.1', 11], ['V2.1.0', 12]]) {
  test(`BPX ${version} never requests fields added by later firmware`, async () => {
    const { device, events } = bpx({ version, enumerate: false, legacyWrites: true });
    if (maxField === 4) device.name = 'BEYBLADE_TOOL_BRD_012F';
    const settings = await device.gatt.getPrimaryService(SETTINGS_SERVICE);
    const get = settings.getCharacteristic;
    const unsupported = [];
    settings.getCharacteristic = async id => {
      if (parseInt(id.slice(6, 8), 16) > maxField) {
        unsupported.push(id);
        throw new Error('Characteristic not found');
      }
      return get(id);
    };
    const link = await connectBpxBluetooth(device);
    assert.equal(await link.readVersion(), maxField === 4 ? null : version);
    assert.equal((await (await link.openSettings()).readSettings()).size, maxField === 4 ? 4 : maxField - 3);
    assert.equal((await (await link.openOta()).info()).ready, true);
    assert.deepEqual(unsupported, []);
    assert.ok(!events.includes('disconnected'));
  });
}

// 手機快取了 V1.4.4 以後的名稱，但裝置已是沒有 0005 的 V1.4.2。
function cachedNameV142(missing) {
  const peripheral = bpx({ enumerate: false, legacyWrites: true });
  const settings = peripheral.device.gatt.getPrimaryService(SETTINGS_SERVICE);
  const getService = peripheral.device.gatt.getPrimaryService;
  peripheral.device.gatt.getPrimaryService = async id => {
    if (id !== SETTINGS_SERVICE) return getService(id);
    const service = await settings;
    return { async getCharacteristic(uuid) {
      if (parseInt(uuid.slice(6, 8), 16) > 4) throw missing;
      return service.getCharacteristic(uuid);
    } };
  };
  return peripheral;
}

test('V1.4.2 shown under a cached BEYBLADE_TOOL01 name is identified by its missing 0005 and can be updated', async () => {
  for (const missing of [new DOMException('missing', 'NotFoundError'), new Error('Characteristic not found')]) {
    const { device, events } = cachedNameV142(missing);
    const link = await connectBpxBluetooth(device);
    assert.equal(link.legacy, false);
    assert.equal(await link.readVersion(), null);
    assert.equal(link.legacy, true);
    const ota = await link.openOta();
    assert.equal(ota.firmwareVersion, null);
    assert.equal((await ota.info()).ready, true);
    assert.equal((await (await link.openSettings()).readSettings()).size, 4);
    assert.ok(!events.includes('disconnected'));
  }
});

test('Bluefy wording for a missing 0005 still identifies V1.2–V1.4.2', async () => {
  for (const missing of [
    new Error('No Characteristics matching UUID c7570005-9040-4c7b-87b1-086ef858ace7 found in Service with UUID c7570001.'),
    'Characteristic not found',
    new Error('Characteristic does not exist'),
  ]) {
    const { device } = cachedNameV142(missing);
    const link = await connectBpxBluetooth(device);
    assert.equal(await link.readVersion(), null);
    assert.equal(link.legacy, true);
    assert.equal((await (await link.openOta()).info()).ready, true);
  }
});

test('a complete settings list identifies V1.4.2 without probing the missing 0005', async () => {
  const { device } = cachedNameV142(new Error('this probe must not happen'));
  const getService = device.gatt.getPrimaryService;
  const probed = [];
  device.gatt.getPrimaryService = async id => {
    const service = await getService(id);
    if (id !== SETTINGS_SERVICE) return service;
    return {
      async getCharacteristic(uuid) { probed.push(uuid.slice(0, 8)); return service.getCharacteristic(uuid); },
      async getCharacteristics() {
        return Promise.all(['02', '03', '04'].map(async suffix =>
          Object.assign(await service.getCharacteristic(uuid(suffix)), { uuid: uuid(suffix).toUpperCase() })));
      },
    };
  };
  const link = await connectBpxBluetooth(device);
  assert.equal(await link.readVersion(), null);
  assert.equal(link.legacy, true);
  assert.ok(!probed.includes('c7570005'));
});

test('errors that do not mean a missing characteristic still stop the version read', async () => {
  for (const error of [new Error('Connection failed'), 'GATT operation failed', new DOMException('Access denied', 'SecurityError')]) {
    const { device } = cachedNameV142(error);
    const link = await connectBpxBluetooth(device);
    await assert.rejects(link.readVersion(), /讀取 BPX 韌體版本/);
    assert.equal(link.legacy, false);
  }
});

test('a device without the settings service, a model or a version is still not treated as a first-generation BPX', async () => {
  const { device, events } = bpx({ enumerate: false });
  const getService = device.gatt.getPrimaryService;
  device.gatt.getPrimaryService = async id => {
    if (id === SETTINGS_SERVICE) throw new DOMException('missing', 'NotFoundError');
    return getService(id);
  };
  const link = await connectBpxBluetooth(device);
  await assert.rejects(link.openOta(), /無法確認/);
  assert.equal(link.legacy, false);
  assert.ok(!events.some(event => event.startsWith('OTA ')));
});

test('the BPX page shows a cached-name V1.4.2 as an old version without a warning', async t => {
  const { device } = cachedNameV142(new DOMException('missing', 'NotFoundError'));
  const { field, tick } = await workspace(t, device);
  await field('connect-ble').click();
  await tick(1500);
  assert.equal(field('device-version').textContent, '舊版');
  assert.equal(field('notice').textContent, '');
  assert.equal(field('retry-ble').hidden, true);
});

test('rejected writes are never replayed through the legacy browser API', async () => {
  let repeated = false;
  const characteristic = {
    writeValueWithResponse: async () => { throw new DOMException('Lost', 'NetworkError'); },
    writeValue: async () => { repeated = true; },
  };
  await assert.rejects(writeBleCommand(characteristic, new Uint8Array(2)), { name: 'NetworkError' });
  assert.equal(repeated, false);
});

async function workspace(t, device, { usbPort, confirm = () => true } = {}) {
  class Field {
    dataset = {};
    listeners = {};
    addEventListener(event, callback) { this.listeners[event] = callback; }
    click() { return this.listeners.click(); }
    append() {}
    replaceChildren() {}
    setAttribute() {}
    checkValidity() { return true; }
    closest() { return this; }
    focus() {}
  }
  const fields = {};
  const created = [];
  const confirms = [];
  const field = id => fields[id] ??= new Field();
  const settings = field('settings');
  settings.dataset.panel = 'settings';
  let picks = 0;
  const options = [];
  const globals = {
    document: {
      createElement: tag => {
        const element = new Field();
        element.tag = tag;
        created.push(element);
        return element;
      },
      getElementById: field,
      querySelectorAll: selector => selector === '[data-panel]' ? [settings] : [],
    },
    isSecureContext: true,
    Option: class { constructor(label, value) { Object.assign(this, { label, value }); options.push(this); } },
    fetch: async () => Response.json({ target: 'BRD_BPX_OTA_IMAGE_V1_C3', files: [] }),
    navigator: {
      bluetooth: { requestDevice: async () => { picks++; return device; } },
      ...(usbPort && { serial: { requestPort: async () => usbPort } }),
    },
    window: {
      confirm: text => { confirms.push(text); return confirm(text); },
      addEventListener() {},
      removeEventListener() {},
    },
  };
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else delete globalThis[key];
    });
  }
  await import('../bpx/app.mjs?test=' + encodeURIComponent(t.name));
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const tick = async ms => {
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
  };
  // 參數欄位依 BPX_PARAMETERS 的順序建立，有選項的參數使用 select。
  const select = id => created.filter(element => element.tag === 'select')[
    BPX_PARAMETERS.filter(parameter => parameter.options).findIndex(parameter => parameter.id === id)];
  return { field, settings, tick, picks: () => picks, options, select, confirms };
}

const settle = async () => {
  for (let i = 0; i < 40; i++) await new Promise(resolve => setImmediate(resolve));
};
const submit = field => field('settings-form').listeners.submit({ preventDefault() {} });

test('BPX device picker opens the workspace before any discovery and only reads parameters on demand', async t => {
  const { device, events } = bpx({ subscribeError: new Error('Unavailable') });
  const { field, settings, tick } = await workspace(t, device);
  await field('connect-ble').click();
  assert.equal(field('device-workspace').hidden, false);
  assert.equal(field('connection-status').textContent, '已連線');
  assert.deepEqual(events, ['connected']);
  await tick(1500);
  assert.equal(field('device-version').textContent, 'V1.5.2');
  assert.deepEqual(events, ['connected', 'read version']);
  settings.click();
  settings.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events.slice(2), ['subscribe settings', 'settings 1']);
  assert.equal(field('settings-status').textContent, '');
  field('back-to-connect').click();
  assert.equal(device.gatt.connected, false);
  assert.equal(field('device-workspace').hidden, true);
  await tick(5000);
  assert.equal(device.gatt.connected, false);
});

for (const [version, available] of [['V2.0.0', false], ['V2.0.1', true]]) {
  test(`BPX ${version} ${available ? 'offers' : 'hides'} the TRIGGER mode`, async t => {
    const { device } = bpx({ version });
    const { field, settings, tick, options } = await workspace(t, device);
    await field('connect-ble').click();
    await tick(1500);
    assert.equal(field('device-version').textContent, version);
    settings.click();
    await new Promise(resolve => setImmediate(resolve));
    const trigger = options.find(option => option.value === '2');
    assert.equal(trigger.label, '觸發偵測（TRIGGER）');
    assert.equal(trigger.disabled, !available);
    assert.equal(trigger.hidden, !available);
    assert.equal(options.find(option => option.value === '1' && option.label.includes('AUTO')).disabled, false);
  });
}

test('failed version read keeps BPX on the workspace and can be retried on the same connection', async t => {
  const { device, events } = bpx();
  const service = await device.gatt.getPrimaryService(SETTINGS_SERVICE);
  const get = service.getCharacteristic;
  service.getCharacteristic = async () => { throw new Error('Connection failed'); };
  const { field, tick, picks } = await workspace(t, device);
  await field('connect-ble').click();
  await tick(1500);
  assert.equal(field('device-workspace').hidden, false);
  assert.equal(field('connection-status').textContent, '已連線');
  assert.match(field('notice').textContent, /讀取 BPX 韌體版本/);
  assert.equal(field('retry-ble').hidden, false);
  service.getCharacteristic = get;
  await field('retry-ble').click();
  assert.equal(field('device-version').textContent, 'V1.5.2');
  assert.deepEqual(events, ['connected', 'read version']);
  assert.equal(picks(), 1);
});

test('an unanswered version read times out and its late callback cannot replace a successful retry', async t => {
  const { device, events } = bpx();
  const service = await device.gatt.getPrimaryService(SETTINGS_SERVICE);
  const get = service.getCharacteristic;
  let finish;
  service.getCharacteristic = async () => ({ readValue: () => new Promise(resolve => { finish = resolve; }) });
  const { field, tick, settings } = await workspace(t, device);
  await field('connect-ble').click();
  await tick(1500);
  await tick(6500);
  assert.equal(field('retry-ble').hidden, false);
  assert.equal(settings.disabled, false);
  assert.equal(field('connection-status').textContent, '已連線');
  assert.match(field('notice').textContent, /逾時/);
  service.getCharacteristic = get;
  await field('retry-ble').click();
  finish(text('V1.4.4'));
  await tick(1);
  field('release-select').listeners.change();
  assert.equal(field('device-version').textContent, 'V1.5.2');
  assert.deepEqual(events, ['connected', 'read version']);
});

test('a disconnect while reading the version never loops the operation after reconnect', async t => {
  const { device, events } = bpx();
  const service = await device.gatt.getPrimaryService(SETTINGS_SERVICE);
  service.getCharacteristic = async () => ({ readValue: async () => {
    device.gatt.disconnect();
    throw new Error('Disconnected');
  } });
  const { field, tick } = await workspace(t, device);
  await field('connect-ble').click();
  await tick(1000);
  await tick(1000);
  await tick(6000);
  assert.deepEqual(events, ['connected', 'disconnected', 'connected']);
  assert.equal(field('connection-status').textContent, '已連線');
  assert.equal(field('retry-ble').hidden, false);
});

test('a disconnect during settings I/O does not start recovery or replay a command', async t => {
  const { device, events } = bpx();
  const service = await device.gatt.getPrimaryService(SETTINGS_SERVICE);
  const request = await service.getCharacteristic(uuid('02'));
  request.writeValueWithResponse = async () => {
    events.push('settings write');
    device.gatt.disconnect();
    throw new Error('Connection lost');
  };
  const { field, tick, settings } = await workspace(t, device);
  await field('connect-ble').click();
  settings.click();
  await tick(0);
  await tick(6000);
  assert.equal(field('retry-ble').hidden, false);
  assert.equal(device.gatt.connected, false);
  await field('retry-ble').click();
  await tick(6000);
  assert.deepEqual(events, ['connected', 'read version', 'subscribe settings', 'settings write', 'disconnected', 'connected']);
});

test('an immediate device disconnect is recovered only once without re-opening the picker or probing again', async t => {
  const { device, events } = bpx();
  const { field, tick, picks } = await workspace(t, device);
  await field('connect-ble').click();
  device.gatt.disconnect();
  await tick(1600);
  assert.equal(field('connection-status').textContent, '已連線');
  await tick(2000);
  assert.deepEqual(events, ['connected', 'disconnected', 'connected']);
  device.gatt.disconnect();
  await tick(5000);
  assert.equal(device.gatt.connected, false);
  assert.equal(field('retry-ble').hidden, false);
  await field('retry-ble').click();
  assert.equal(field('connection-status').textContent, '已連線');
  assert.equal(picks(), 1);
});

test('returning while waiting for automatic recovery cancels the reconnect', async t => {
  const { device, events } = bpx();
  const { field, tick } = await workspace(t, device);
  await field('connect-ble').click();
  device.gatt.disconnect();
  field('back-to-connect').click();
  await tick(5000);
  assert.equal(field('device-workspace').hidden, true);
  assert.deepEqual(events, ['connected', 'disconnected']);
});

test('a transient initial GATT failure retries the same selection, never a permission denial', async t => {
  const { device, events } = bpx();
  const connect = device.gatt.connect.bind(device.gatt);
  let attempts = 0;
  device.gatt.connect = async () => {
    if (!attempts++) throw new DOMException('Connection failed', 'NetworkError');
    return connect();
  };
  const { field, tick, picks } = await workspace(t, device);
  const result = field('connect-ble').click();
  await tick(0);
  await tick(1500);
  await result;
  assert.equal(field('connection-status').textContent, '已連線');
  assert.equal(picks(), 1);
  assert.equal(attempts, 2);
  field('back-to-connect').click();
  device.gatt.connect = async () => {
    attempts++;
    throw new DOMException('Access denied', 'SecurityError');
  };
  await field('connect-ble').click();
  await tick(5000);
  assert.equal(attempts, 3);
  assert.match(field('notice').textContent, /建立藍牙連線.*SecurityError/);
  assert.deepEqual(events, ['connected', 'disconnected']);
});

test('USB parameter settings identify the BPX and warn before disabling Bluetooth', async t => {
  const { device } = bpx();
  const port = new BpxUsbPort();
  let answer = false;
  const { field, settings, select, confirms } = await workspace(t, device, { usbPort: port, confirm: () => answer });
  await field('connect-usb').click();
  assert.equal(settings.hidden, false);
  settings.click();
  await settle();
  assert.equal(field('device-version').textContent, 'V2.1.0');
  assert.equal(field('connection-status').textContent, '已連線');
  assert.equal(field('settings-connect').hidden, true);
  assert.deepEqual(port.requests, [0x30, 0x31]);
  const bluetooth = select(9);
  assert.equal(bluetooth.value, '0');
  assert.equal(bluetooth.disabled, false);

  bluetooth.value = '1';
  field('settings-form').listeners.input();
  assert.equal(field('settings-save').disabled, false);
  await submit(field);
  assert.equal(confirms.length, 1);
  assert.match(confirms[0], /USB 有線/);
  assert.match(field('settings-status').textContent, /已取消/);
  assert.equal(port.values.get(9), 0);
  assert.deepEqual(port.requests, [0x30, 0x31]);

  answer = true;
  await submit(field);
  await settle();
  assert.equal(confirms.length, 2);
  assert.equal(port.values.get(9), 1);
  assert.match(field('settings-status').textContent, /藍牙已停用/);

  // 改回啟用不需要確認。
  bluetooth.value = '0';
  field('settings-form').listeners.input();
  await submit(field);
  await settle();
  assert.equal(confirms.length, 2);
  assert.equal(port.values.get(9), 0);
  assert.match(field('settings-status').textContent, /藍牙已重新啟用/);

  field('back-to-connect').click();
  await settle();
  assert.equal(port.requests.at(-1), 0x32);
  assert.equal(port.closed, 1);
});

test('USB parameter settings name a BPX PRO instead of writing to it', async t => {
  const { device } = bpx();
  const port = new BpxUsbPort({ identity: 'V1.1.0' });
  const { field, settings } = await workspace(t, device, { usbPort: port });
  await field('connect-usb').click();
  settings.click();
  await settle();
  assert.match(field('settings-status').textContent, /BPX PRO/);
  assert.equal(field('settings-connect').hidden, false);
  assert.deepEqual(port.requests, [0x30]);
  assert.equal(port.closed, 1);
});

test('disabling Bluetooth over Bluetooth warns first and does not reconnect after the BPX drops the link', async t => {
  const { device, events } = bpx({ version: 'V2.1.0' });
  const { field, settings, tick, select, confirms } = await workspace(t, device);
  await field('connect-ble').click();
  await tick(1500);
  settings.click();
  await new Promise(resolve => setImmediate(resolve));
  await settle();
  const bluetooth = select(9);
  assert.equal(bluetooth.value, '0');
  bluetooth.value = '1';
  field('settings-form').listeners.input();
  await submit(field);
  await settle();
  assert.equal(confirms.length, 1);
  assert.match(confirms[0], /這次藍牙連線也會中斷/);
  assert.ok(events.includes('settings 3'));
  assert.match(field('settings-status').textContent, /已停用藍牙/);
  const writes = events.length;

  device.gatt.disconnect();
  await tick(6000);
  assert.match(field('notice').textContent, /已停用藍牙/);
  assert.equal(field('retry-ble').hidden, true);
  assert.deepEqual(events.slice(writes), ['disconnected']);
});
