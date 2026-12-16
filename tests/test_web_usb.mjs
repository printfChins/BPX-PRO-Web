import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { crc32, inflateSync } from 'node:zlib';
import { inspectFirmware } from '../ota.mjs';
import * as usb from '../usb.mjs';

const { flashUsbFirmware, loadUsbImages, loadUsbManifest } = usb;

const firmwareFolder = new URL('../firmware/bpx-pro/', import.meta.url);
const offsets = [0x0, 0x8000, 0xe000, 0x10000];
const nvsAddress = 0x9000;
const nvsSize = 0x5000;

async function packagedFetch(url) {
  const filename = new URL(url).pathname.split('/').pop();
  try {
    return new Response(await readFile(new URL(filename, firmwareFolder)));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return new Response(null, { status: 404 });
  }
}

test('the USB package exposes all four images and shares the BLE application binary', async () => {
  const manifest = await loadUsbManifest(packagedFetch);
  const images = await loadUsbImages(manifest, packagedFetch);
  assert.deepEqual(images.map(part => part.address), offsets);
  assert.deepEqual(images[3].data, new Uint8Array(await readFile(new URL('BRD_BPX_PRO_IDF.bin', firmwareFolder))));
  assert.deepEqual(inspectFirmware(images[3].data), { version: manifest.version, target: manifest.target });
  assert.equal(Buffer.from(images[3].data).includes('BRD_BPX_OTA_IMAGE_V1_C3'), false);
});

test('the USB package must declare the BPX PRO target', async () => {
  const manifest = await loadUsbManifest(packagedFetch);
  manifest.target = 'BRD_BPX_C3_V1';
  await assert.rejects(loadUsbManifest(async () => Response.json(manifest)), /BPX PRO/);
});

test('the manifest cannot redirect a write into NVS', async () => {
  const manifest = await loadUsbManifest(packagedFetch);
  manifest.parts[1].address = 0x9000;
  await assert.rejects(loadUsbManifest(async () => Response.json(manifest)), /分區/);
});

test('a corrupt or missing file prevents creating the USB image set', async () => {
  const manifest = await loadUsbManifest(packagedFetch);
  const badPart = manifest.parts[1];
  await assert.rejects(loadUsbImages(manifest, url => String(url).endsWith(badPart.file)
    ? new Response(new Uint8Array(badPart.size))
    : packagedFetch(url)), /校驗/);
  await assert.rejects(loadUsbImages(manifest, url => String(url).endsWith(badPart.file)
    ? new Response(null, { status: 404 })
    : packagedFetch(url)), /下載/);
});

test('the application-only download validates the published package and passes cancellation to fetch', async () => {
  const manifest = await loadUsbManifest(packagedFetch);
  const fetched = [];
  const { signal } = new AbortController();
  const app = await usb.loadUsbApplication(manifest, (url, options) => {
    assert.equal(options.signal, signal);
    fetched.push(url.pathname.split('/').pop());
    return packagedFetch(url);
  }, signal);
  assert.deepEqual(fetched, ['BRD_BPX_PRO_IDF.bin']);
  assert.equal(inspectFirmware(app).version, manifest.version);
});

const parts = offsets.map((address, index) => ({ address, data: new Uint8Array(100 * (index + 1)) }));
const blankFlash = new Map([
  [0x8000, Buffer.alloc(0xc00, 0xff)],
  [nvsAddress, Buffer.alloc(nvsSize, 0xff)],
  ...[0, 0x10000, 0x150000, 0x1b0000, 0x200000].map(address => [address, Buffer.alloc(320, 0xff)]),
]);

function serialDevice({ chip = 'ESP32-C3', size = '4MB', failWrite = false, failReset = false,
  flash = blankFlash, corruptDigest = false, onConnect,
} = {}) {
  const calls = [];
  let lastRead;
  class Transport {
    constructor(port) { this.port = port; }
    async disconnect() { calls.push('disconnect'); }
    async read() { return digest(lastRead, corruptDigest); }
  }
  class ESPLoader {
    chip = { CHIP_NAME: chip, readMac: async () => this.port.mac };
    constructor({ transport }) { this.port = transport.port; }
    async main() {
      calls.push('connect');
      await onConnect?.(this.port);
    }
    async detectFlashSize() { return size; }
    async readFlash(address, size) {
      calls.push(['read', address, size]);
      assert.ok(flash.has(address), `Unexpected flash read at ${address.toString(16)}`);
      lastRead = flash.get(address).subarray(0, size);
      return lastRead;
    }
    async writeFlash(options) {
      calls.push(options);
      if (failWrite) throw new Error('write failed');
      options.reportProgress(0, 10, 10);
      options.reportProgress(1, 5, 10);
      options.reportProgress(3, 10, 10);
    }
    async after(mode) {
      calls.push(mode);
      if (failReset) throw new Error('USB re-enumerated');
    }
  }
  return { calls, loadTools: async () => ({ Transport, ESPLoader }) };
}

test('USB checks the chip and writes the intended regions without an erase-all', async () => {
  const { calls, loadTools } = serialDevice();
  const progress = [];
  const result = await flashUsbFirmware({}, parts, {
    loadTools,
    onProgress: (written, total) => progress.push([written, total]),
  });
  assert.equal(result.restarted, true);
  const [connection, write, reset, close] = calls;
  assert.equal(connection, 'connect');
  assert.deepEqual(write.fileArray, parts);
  assert.equal(write.eraseAll, false);
  assert.equal(write.flashSize, '4MB');
  assert.deepEqual(progress, [[100, 1000], [200, 1000], [1000, 1000]]);
  assert.equal(reset, 'hard_reset');
  assert.equal(close, 'disconnect');
});

test('a different chip or smaller flash closes the connection before any write', async () => {
  for (const options of [{ chip: 'ESP32-S3' }, { size: '2MB' }]) {
    const { calls, loadTools } = serialDevice(options);
    await assert.rejects(flashUsbFirmware({}, parts, { loadTools }), /ESP32-C3|4 MB/);
    assert.deepEqual(calls, ['connect', 'disconnect']);
  }
});

test('a failed write closes the port and a failed reset still reports a verified write', async () => {
  const failedWrite = serialDevice({ failWrite: true });
  await assert.rejects(flashUsbFirmware({}, parts, failedWrite), /write failed/);
  assert.deepEqual(failedWrite.calls.slice(2), ['disconnect']);
  const failedReset = serialDevice({ failReset: true });
  assert.deepEqual(await flashUsbFirmware({}, parts, failedReset), { restarted: false });
  assert.equal(failedReset.calls.at(-1), 'disconnect');
});

const target = 'BRD_BPX_PRO_C3_V1';
const packagedTable = await readFile(new URL('partition-table.bin', firmwareFolder));

// 依 ESP-IDF 格式產生分區表：每筆 32 bytes，最後一筆是 0xEBEB 與前面所有項目的 MD5。
function partitionTable(entries) {
  const bytes = Buffer.alloc(0xc00, 0xff);
  entries.forEach(([name, type, subtype, address, size], index) => {
    const entry = bytes.subarray(index * 32, index * 32 + 32);
    entry.fill(0);
    entry.set([0xaa, 0x50, type, subtype]);
    entry.writeUInt32LE(address, 4);
    entry.writeUInt32LE(size, 8);
    entry.write(name, 12);
  });
  const end = entries.length * 32;
  bytes.set([0xeb, 0xeb], end);
  createHash('md5').update(bytes.subarray(0, end)).digest().copy(bytes, end + 16);
  return bytes;
}

// 已出貨裝置（V1.0.x）的分區表：兩個 1984 KiB 應用程式分區與 core dump。
const table = partitionTable([
  ['nvs', 1, 2, 0x9000, 0x5000],
  ['otadata', 1, 0, 0xe000, 0x2000],
  ['app0', 0, 0x10, 0x10000, 0x1f0000],
  ['app1', 0, 0x11, 0x200000, 0x1f0000],
  ['coredump', 1, 3, 0x3f0000, 0x10000],
]);
const appPrefix = (await readFile(new URL('BRD_BPX_PRO_IDF.bin', firmwareFolder))).subarray(0, 320);

function digest(bytes, corrupt = false) {
  const md5 = createHash('md5').update(bytes).digest();
  if (corrupt) md5[0] ^= 1;
  return md5;
}

function otaRecord(sequence, state = 0xffffffff, corrupt = false) {
  const record = Buffer.alloc(32, 0xff);
  if (sequence === undefined) return record;
  record.writeUInt32LE(sequence, 0);
  record.writeUInt32LE(state, 24);
  record.writeUInt32LE(crc32(record.subarray(0, 4), 0xffffffff), 28);
  if (corrupt) record[28] ^= 1;
  return record;
}

function application(version, marker = target, project = 'BRD_BPX_PRO_IDF') {
  const data = Buffer.from(appPrefix);
  data.fill(0, 48, 112);
  data.write(version, 48);
  data.write(project, 80);
  data.fill(0, 288);
  data.write(marker, 288);
  return data;
}

function deviceFlash({ first = otaRecord(), second = otaRecord(), layout = table,
  app0 = application('V1.0.0'), app1 = application('V1.0.1'), app1Address = 0x200000,
  nvs = blankFlash.get(nvsAddress),
} = {}) {
  return new Map([[0x8000, layout], [nvsAddress, nvs], [0xe000, first], [0xf000, second],
    [0x10000, app0], [app1Address, app1]]);
}

const completedQc = Buffer.from('4250514301a5030500082301ff0f0000bf0a', 'hex');

function qcNvs({ result = completedQc, indexed = true, corrupt = false, erased = false, moved = false } = {}) {
  const nvs = Buffer.alloc(nvsSize, 0xff);
  const previous = nvs.subarray(0x3000, 0x4000);
  const current = nvs.subarray(0x1000, 0x2000);
  for (const [page, sequence, state] of [[previous, 19, 0xfffffffc], [current, 20, 0xfffffffe]]) {
    page.writeUInt32LE(state, 0);
    page.writeUInt32LE(sequence, 4);
    page[8] = 0xfe;
    page.writeUInt32LE(crc32(page.subarray(4, 28), 0xffffffff), 28);
  }

  function entry(page, index, namespace, type, key, value, { span = 1, chunk = 0xff } = {}) {
    const offset = 64 + index * 32;
    const item = page.subarray(offset, offset + 32);
    item.set([namespace, type, span, chunk]);
    item.fill(0, 8, 24);
    item.write(key, 8);
    item.set(value, 24);
    item.writeUInt32LE(crc32(Buffer.concat([item.subarray(0, 4), item.subarray(8)]), 0xffffffff), 4);
    for (let slot = index; slot < index + span; slot++) page[32 + (slot >> 2)] &= ~(1 << (slot % 4 * 2));
  }

  entry(previous, 0, 0, 0x01, 'settings', [1]);
  entry(previous, 1, 1, 0x01, 'brightness', [7]);
  entry(previous, 2, 0, 0x01, 'bpx_factory_qc', [2]);
  entry(previous, 3, 2, 0x01, 'started', [1]);
  if (!result) return nvs;

  const dataHeader = Buffer.alloc(8, 0xff);
  dataHeader.writeUInt16LE(result.length, 0);
  dataHeader.writeUInt32LE(crc32(result, 0xffffffff), 4);
  entry(current, 0, 2, 0x42, 'result', dataHeader, { span: 2, chunk: 0x80 });
  current.set(result, 96);
  if (corrupt) current[96] ^= 1;
  // Garbage collection can move a live blob chunk to a newer page than its index.
  if (indexed) entry(moved ? previous : current, moved ? 4 : 2, 2, 0x48, 'result',
    [result.length, 0, 0, 0, 1, 0x80, 0xff, 0xff]);
  if (erased) current[32] = 0xc0;
  return nvs;
}

function qcBackupStorage() {
  const backups = new Map();
  return {
    backups,
    getItem: key => backups.get(key) ?? null,
    setItem: (key, value) => backups.set(key, value),
    removeItem: key => backups.delete(key),
  };
}

test('USB inspection follows the highest valid OTA sequence before any flash write', async () => {
  const { calls, loadTools } = serialDevice({ flash: deviceFlash({
    first: otaRecord(3, 2), second: otaRecord(4),
  }) });
  const stages = [];
  const session = await usb.connectUsbDevice({}, { loadTools, onStage: stage => stages.push(stage) });
  assert.equal(session.target, target);
  assert.equal(session.version, 'V1.0.1');
  assert.equal(session.alternateVersion, 'V1.0.0');
  assert.deepEqual(stages, ['connecting', 'checking']);
  assert.deepEqual(calls, ['connect', ['read', 0x8000, 0xc00], ['read', 0xe000, 32],
    ['read', 0xf000, 32], ['read', 0x200000, 320], ['read', 0x10000, 320]]);
  await Promise.all([session.disconnect(), session.disconnect()]);
  assert.deepEqual(calls.slice(6), ['hard_reset', 'disconnect']);
  await assert.rejects(session.flash(parts), /連線/);
});

test('USB exposes a newer fallback image even when its OTA record is aborted', async () => {
  const flash = deviceFlash({ first: otaRecord(3), second: otaRecord(4, 4), app1: application('V2.0.0') });
  const session = await usb.connectUsbDevice({}, serialDevice({ flash }));
  assert.equal(session.version, 'V1.0.0');
  assert.equal(session.alternateVersion, 'V2.0.0');
  await session.disconnect();
});

test('USB distinguishes an unidentified fallback from an erased slot', async () => {
  const unidentified = application('V2.0.0', 'BRD_BPX_C3_V1', 'BRD_BPX_IDF');
  for (const [app1, expected] of [[unidentified, null], [Buffer.alloc(320, 0xff), undefined]]) {
    const flash = deviceFlash({ app1 });
    const session = await usb.connectUsbDevice({}, serialDevice({ flash }));
    assert.equal(session.version, 'V1.0.0');
    assert.equal(session.alternateVersion, expected);
    await session.disconnect();
  }
});

test('USB ignores erased, CRC-invalid, aborted and invalid OTA records', async () => {
  for (const second of [otaRecord(), otaRecord(4, 2, true), otaRecord(4, 4), otaRecord(4, 3)]) {
    const flash = deviceFlash({ first: otaRecord(3, 1), second });
    const session = await usb.connectUsbDevice({}, serialDevice({ flash }));
    assert.equal(session.version, 'V1.0.0');
    await session.disconnect();
  }
});

test('USB reads the initial OTA slot and supports legacy BPX PRO IDF metadata', async () => {
  const factorySession = await usb.connectUsbDevice({}, serialDevice({ flash: deviceFlash() }));
  assert.equal(factorySession.version, 'V1.0.0');
  await factorySession.disconnect();

  // The 1,280 KiB layout uses the same NVS and otadata regions, with app1 before SPIFFS.
  const layout = Buffer.from(table);
  layout.writeUInt32LE(0x140000, 0x48);
  layout.writeUInt32LE(0x150000, 0x64);
  layout.writeUInt32LE(0x140000, 0x68);
  layout.copy(layout, 0xa0, 0x80, 0xa0);
  layout.fill(0, 0x80, 0xa0);
  layout.set([0xaa, 0x50, 0x01, 0x82], 0x80);
  layout.writeUInt32LE(0x290000, 0x84);
  layout.writeUInt32LE(0x160000, 0x88);
  layout.write('spiffs', 0x8c);
  const legacyFlash = deviceFlash({ layout, second: otaRecord(2),
    app1Address: 0x150000, app1: application('V1.0.0', 'BRD_BPX_OTA_IMAGE_V1_C3'),
  });
  const legacySession = await usb.connectUsbDevice({}, serialDevice({ flash: legacyFlash }));
  assert.equal(legacySession.target, target);
  assert.equal(legacySession.version, 'V1.0.0');
  assert.equal(legacySession.alternateVersion, 'V1.0.0');
  await legacySession.disconnect();
});

test('USB accepts the V1.1.0 partition table with the boot logo partition', async () => {
  // Two 1,664 KiB app slots, then the 704 KiB boot logo partition in place of the core dump.
  const layout = Buffer.from(table);
  layout.writeUInt32LE(0x1a0000, 0x48);
  layout.writeUInt32LE(0x1b0000, 0x64);
  layout.writeUInt32LE(0x1a0000, 0x68);
  layout.fill(0, 0x80, 0xa0);
  layout.set([0xaa, 0x50, 0x01, 0x40], 0x80);
  layout.writeUInt32LE(0x350000, 0x84);
  layout.writeUInt32LE(0xb0000, 0x88);
  layout.write('bootlogo', 0x8c);
  layout.fill(0xff, 0xa0);
  assert.deepEqual(usb.inspectPartitions(layout).apps.map(({ address, size }) => [address, size]),
    [[0x10000, 0x1a0000], [0x1b0000, 0x1a0000]]);
  // 網站發布的分區表就是這個版面。
  assert.deepEqual(usb.inspectPartitions(packagedTable).apps.map(({ address, size }) => [address, size]),
    [[0x10000, 0x1a0000], [0x1b0000, 0x1a0000]]);
  const flash = deviceFlash({ layout, second: otaRecord(2), app1Address: 0x1b0000, app1: application('V1.1.0') });
  const session = await usb.connectUsbDevice({}, serialDevice({ flash }));
  assert.equal(session.version, 'V1.1.0');
  assert.equal(session.alternateVersion, 'V1.0.0');
  await session.disconnect();

  // The boot logo partition is only valid with the smaller app slots.
  const mixed = Buffer.from(layout);
  mixed.writeUInt32LE(0x1f0000, 0x48);
  assert.throws(() => usb.inspectPartitions(mixed), /分區/);
});

test('USB closes and restores the device when it cannot verify the running application', async () => {
  const corruptTable = Buffer.from(table);
  corruptTable[0xb0] ^= 1;
  const unterminatedMarker = application('V1.0.0', 'BRD_BPX_C3_V1');
  unterminatedMarker.fill(0xff, 288 + 'BRD_BPX_C3_V1'.length);
  for (const options of [
    { flash: deviceFlash({ layout: corruptTable }) },
    { flash: deviceFlash({ second: otaRecord(2), app1: application('V1.0.1', 'BRD_BPX_C3_V1') }) },
    { flash: deviceFlash({ app0: unterminatedMarker }) },
    { flash: deviceFlash({ app0: application('V1.0.0', target, 'BRD_BPX_IDF') }) },
    { flash: deviceFlash({ app0: application('') }) },
    { flash: deviceFlash(), corruptDigest: true },
  ]) {
    const device = serialDevice(options);
    await assert.rejects(usb.connectUsbDevice({}, device), /分區|BPX PRO|版本|校驗/);
    assert.deepEqual(device.calls.slice(-2), ['hard_reset', 'disconnect']);
    assert.ok(device.calls.every(operation => typeof operation === 'string' || operation[0] === 'read'));
  }
});

test('a verified USB session writes using the existing connection and rejects NVS addresses', async () => {
  const invalidDevice = serialDevice({ flash: deviceFlash() });
  const invalidSession = await usb.connectUsbDevice({}, invalidDevice);
  await assert.rejects(invalidSession.flash(parts.map((part, index) => index === 1
    ? { ...part, address: 0x9000 } : part)), /分區/);
  assert.ok(invalidDevice.calls.every(operation => typeof operation === 'string' || operation[0] === 'read'));
  await invalidSession.disconnect();

  const device = serialDevice({ flash: deviceFlash() });
  const session = await usb.connectUsbDevice({}, device);
  const stages = [];
  const flashing = session.flash(parts, { onStage: stage => stages.push(stage) });
  const closing = session.disconnect();
  await assert.rejects(session.flash(parts), /連線/);
  const result = await flashing;
  await closing;
  assert.deepEqual(result, { restarted: true });
  assert.deepEqual(stages, ['writing', 'restarting']);
  assert.equal(device.calls.filter(operation => operation === 'connect').length, 1);
  const [write, reset, close] = device.calls.slice(-3);
  assert.deepEqual(write.fileArray, parts);
  assert.equal(write.eraseAll, false);
  assert.equal(reset, 'hard_reset');
  assert.equal(close, 'disconnect');
});

test('desktop keeps its Web Serial chooser and Android avoids the RFCOMM-only chooser', async () => {
  const desktopPort = {};
  const desktop = {
    serial: { requestPort: () => Promise.resolve(desktopPort) },
    usb: { requestDevice: () => assert.fail('Desktop should use Web Serial') },
  };
  assert.equal(usb.usbSupported(desktop), true);
  assert.equal(await usb.requestUsbPort(desktop), desktopPort);
  assert.equal(usb.usbSupported({}), false);

  const cancelled = new DOMException('No device selected', 'NotFoundError');
  let chosen = false;
  const android = {
    userAgentData: { platform: 'Android' },
    serial: { requestPort: () => assert.fail('Android should choose the attached USB device') },
    usb: { requestDevice(options) {
      chosen = true;
      assert.deepEqual(options, { filters: [{ vendorId: 0x303a, productId: 0x1001 }] });
      return Promise.reject(cancelled);
    } },
  };
  assert.equal(usb.usbSupported(android), true);
  const request = usb.requestUsbPort(android);
  assert.equal(chosen, true, 'The chooser must be called in the user gesture');
  await assert.rejects(request, error => error === cancelled);
});

function encodeSlip(bytes) {
  const escaped = [];
  for (const byte of bytes) {
    if (byte === 0xc0) escaped.push(0xdb, 0xdc);
    else if (byte === 0xdb) escaped.push(0xdb, 0xdd);
    else escaped.push(byte);
  }
  return Buffer.from([0xc0, ...escaped, 0xc0]);
}

function decodeSlip(bytes) {
  assert.equal(bytes[0], 0xc0);
  assert.equal(bytes.at(-1), 0xc0);
  const unescaped = [];
  for (let i = 1; i < bytes.length - 1; i++) {
    if (bytes[i] === 0xdb) unescaped.push(bytes[++i] === 0xdc ? 0xc0 : 0xdb);
    else unescaped.push(bytes[i]);
  }
  return Buffer.from(unescaped);
}

const endpoint = (direction, endpointNumber, type = 'bulk') => ({ direction, endpointNumber, type, packetSize: 64 });
function usbInterface(interfaceNumber, interfaceClass, interfaceSubclass, endpoints) {
  const alternate = { alternateSetting: 0, interfaceClass, interfaceSubclass, interfaceProtocol: 0, endpoints };
  return { interfaceNumber, alternate, alternates: [alternate] };
}

// The boundary double uses Espressif's 303a:1001 CDC descriptors and ROM/stub SLIP packets.
class EspUsbDevice {
  vendorId = 0x303a;
  productId = 0x1001;
  configuration = null;
  configurations = [{ configurationValue: 1, interfaces: [
    usbInterface(0, 0x02, 0x02, [endpoint('in', 2, 'interrupt')]),
    usbInterface(1, 0x0a, 0x02, [endpoint('out', 1), endpoint('in', 1)]),
    usbInterface(2, 0xff, 0xff, [endpoint('out', 2), endpoint('in', 3)]),
  ] }];
  opened = false;
  claimed = [];
  signals = [];
  reads = [];
  erases = 0;
  written = new Map();
  queue = Buffer.alloc(0);

  constructor(flash, { rejectRead = false, rejectClaim = false, allowWrite = false } = {}) {
    this.flash = Buffer.alloc(4 * 1024 * 1024, 0xff);
    for (const [address, data] of flash) this.flash.set(data, address);
    this.rejectRead = rejectRead;
    this.rejectClaim = rejectClaim;
    this.allowWrite = allowWrite;
  }

  async open() { this.opened = true; }
  async selectConfiguration(value) {
    assert.equal(value, 1);
    [this.configuration] = this.configurations;
  }
  async claimInterface(number) {
    if (number === 1 && this.rejectClaim) throw new DOMException('Access denied', 'SecurityError');
    this.claimed.push(number);
  }
  async close() {
    this.opened = false;
    this.claimed.length = 0;
    this.receive?.();
  }
  async controlTransferOut({ requestType, recipient, request, index, value }, data) {
    assert.equal(requestType, 'class');
    assert.equal(recipient, 'interface');
    assert.equal(index, 0);
    assert.ok(this.claimed.includes(index));
    if (request === 0x20) {
      assert.deepEqual([...data], [0x00, 0xc2, 0x01, 0, 0, 0, 8]);
    } else {
      assert.equal(request, 0x22);
      this.signals.push(value);
    }
    return { status: 'ok', bytesWritten: data?.byteLength ?? 0 };
  }
  async transferIn(number, length) {
    assert.equal(number, 1);
    assert.ok(this.claimed.includes(1));
    if (this.queue.length === 0) await new Promise(resolve => { this.receive = resolve; });
    if (!this.opened) throw new DOMException('Device closed', 'NetworkError');
    const data = this.queue.subarray(0, length);
    this.queue = this.queue.subarray(data.byteLength);
    return { status: 'ok', data: new DataView(data.buffer, data.byteOffset, data.byteLength) };
  }
  async transferOut(number, bytes) {
    assert.equal(number, 1);
    assert.ok(this.claimed.includes(1));
    const packet = decodeSlip(bytes);
    let replies;
    if (this.reading) {
      const { data, sent } = this.reading;
      assert.equal(packet.readUInt32LE(0), sent);
      if (sent === data.length) {
        replies = [digest(data)];
        this.reading = null;
      } else {
        const chunk = data.subarray(sent, sent + 4096);
        this.reading.sent += chunk.length;
        replies = [chunk];
      }
    } else {
      assert.equal(packet[0], 0);
      const command = packet[1];
      const responseLength = command === 0x14 ? 20 : command === 0x13 ? 16 : 0;
      const reply = Buffer.alloc(10 + responseLength);
      reply[0] = 1;
      reply[1] = command;
      reply.writeUInt16LE(reply.length - 8, 2);
      replies = [reply];
      switch (command) {
        case 0x08: // ROM sends eight sync responses.
          reply.writeUInt32LE(0x20120707, 4);
          replies = Array(8).fill(reply);
          break;
        case 0x14: // GET_SECURITY_INFO identifies an unsecured ESP32-C3.
          reply.writeUInt32LE(5, 20);
          break;
        case 0x0a: {
          const address = packet.readUInt32LE(8);
          if (address === 0x60002058) reply.writeUInt32LE(0x1640ef, 4); // Flash JEDEC ID
          if (address === 0x60008850) reply.writeUInt32LE(3 << 18, 4); // C3 revision 3
          break;
        }
        case 0x06: // Leaving the ROM RAM download mode starts the stub.
          replies.push(Buffer.from('OHAI'));
          break;
        case 0xd0: // ESP_ERASE_FLASH
          assert.ok(this.allowWrite, 'Version inspection must never erase the chip');
          this.erases++;
          this.flash.fill(0xff);
          this.written.clear();
          break;
        case 0xd2: {
          if (this.rejectRead) throw new DOMException('Cable removed', 'NetworkError');
          const address = packet.readUInt32LE(8);
          const size = packet.readUInt32LE(12);
          this.reads.push(address);
          const data = this.flash.subarray(address, address + size);
          const chunk = data.subarray(0, 4096);
          this.reading = { data, sent: chunk.length };
          replies.push(chunk);
          break;
        }
        case 0x10: { // FLASH_DEFL_BEGIN
          assert.ok(this.allowWrite, 'Version inspection must never erase a flash region');
          const size = packet.readUInt32LE(8);
          const address = packet.readUInt32LE(20);
          assert.ok([...offsets, nvsAddress].includes(address));
          if (this.failWriteAt === address) throw new DOMException('Cable removed', 'NetworkError');
          this.compressedWrite = { address, size, chunks: [] };
          break;
        }
        case 0x11: { // FLASH_DEFL_DATA
          const { chunks } = this.compressedWrite;
          assert.equal(packet.readUInt32LE(12), chunks.length);
          assert.equal(packet.readUInt32LE(8), packet.length - 24);
          chunks.push(packet.subarray(24));
          break;
        }
        case 0x12: { // FLASH_DEFL_END
          const { address, size, chunks } = this.compressedWrite;
          const image = inflateSync(Buffer.concat(chunks));
          assert.equal(image.length, size);
          this.flash.set(image, address);
          this.written.set(address, image);
          this.compressedWrite = undefined;
          break;
        }
        case 0x13: { // SPI_FLASH_MD5
          const image = this.written.get(packet.readUInt32LE(8));
          assert.equal(image.length, packet.readUInt32LE(12));
          digest(image).copy(reply, 8);
          break;
        }
        case 0x05: // MEM_BEGIN
        case 0x07: // MEM_DATA
        case 0x09: // WRITE_REG configures the temporary SPI controller registers.
          break;
        default:
          assert.fail(`Unexpected or write-capable command 0x${command.toString(16)}`);
      }
    }
    this.queue = Buffer.concat([this.queue, ...replies.map(encodeSlip)]);
    this.receive?.();
    return { status: 'ok', bytesWritten: bytes.byteLength };
  }
}

function androidHost(device) {
  const usbManager = new EventTarget();
  usbManager.requestDevice = async () => device;
  return { userAgent: 'Mozilla/5.0 (Linux; Android 16)', usb: usbManager };
}

test('the bundled esptool reads a native ESP32-C3 over Android WebUSB', { timeout: 8000 }, async () => {
  const device = new EspUsbDevice(deviceFlash({ second: otaRecord(2) }));
  const host = androidHost(device);
  const port = await usb.requestUsbPort(host);
  const session = await usb.connectUsbDevice(port);
  assert.equal(session.version, 'V1.0.1');
  assert.deepEqual(device.claimed, [0, 1]);
  assert.deepEqual(device.reads, [0x8000, 0xe000, 0xf000, 0x200000, 0x10000]);
  assert.ok(device.signals.includes(3), 'Entering USB download mode requires the combined DTR/RTS state');
  assert.deepEqual(await session.disconnect(), { restarted: true });
  assert.deepEqual(device.signals.slice(-4), [2, 2, 0, 0]);
  assert.equal(device.opened, false);
});

test('the bundled esptool verifies all four package writes over Android WebUSB', { timeout: 8000 }, async () => {
  const device = new EspUsbDevice(deviceFlash(), { allowWrite: true });
  const port = await usb.requestUsbPort(androidHost(device));
  const session = await usb.connectUsbDevice(port);
  const images = await loadUsbImages(await loadUsbManifest(packagedFetch), packagedFetch);
  assert.deepEqual(await session.flash(images), { restarted: true });
  assert.equal(device.erases, 0);
  assert.deepEqual([...device.written.keys()], offsets);
  for (const { address, data } of images) assert.deepEqual(device.written.get(address), Buffer.from(data));
  assert.equal(device.opened, false);
});

test('a failed WebUSB transfer unlocks esptool and releases the device', { timeout: 8000 }, async () => {
  const device = new EspUsbDevice(deviceFlash(), { rejectRead: true });
  const port = await usb.requestUsbPort(androidHost(device));
  await assert.rejects(usb.connectUsbDevice(port), /Cable removed/);
  assert.equal(port.readable, null);
  assert.equal(port.writable, null);
  assert.equal(device.opened, false);
});

test('WebUSB releases a partially claimed device and forwards its physical detach', async () => {
  const device = new EspUsbDevice(deviceFlash(), { rejectClaim: true });
  const host = androidHost(device);
  const port = await usb.requestUsbPort(host);
  await assert.rejects(port.open({ baudRate: 115200 }), /USB/);
  assert.equal(device.opened, false);

  device.rejectClaim = false;
  await port.open({ baudRate: 115200 });
  let notifications = 0;
  port.addEventListener('disconnect', () => notifications++);
  host.usb.dispatchEvent(Object.assign(new Event('disconnect'), { device: {} }));
  host.usb.dispatchEvent(Object.assign(new Event('disconnect'), { device }));
  host.usb.dispatchEvent(Object.assign(new Event('disconnect'), { device }));
  assert.equal(notifications, 1);
  assert.equal(device.opened, false);
});

test('direct USB install captures the blank board while the release is still downloading', { timeout: 8000 }, async () => {
  const board = new EspUsbDevice(blankFlash, { allowWrite: true });
  board.productName = 'USB JTAG/serial debug unit';
  const other = new EspUsbDevice(new Map());
  other.productName = 'Other device';
  const environment = androidHost(board);
  environment.usb.getDevices = async () => [other, board];
  environment.usb.requestDevice = () => assert.fail('An authorized matching board needs no chooser');
  const manifestReady = Promise.withResolvers();
  const downloadStarted = Promise.withResolvers();
  const installing = usb.installUsbFirmware({
    environment,
    fetchFile: async url => {
      if (url.pathname.endsWith('usb-manifest.json')) await manifestReady.promise;
      return packagedFetch(url);
    },
    onStage(stage) {
      if (stage === 'preparing') downloadStarted.resolve();
    },
  });
  await Promise.race([downloadStarted.promise, installing]);
  assert.equal(board.opened, true);
  assert.ok(board.signals.includes(3), 'The board entered download mode before the manifest arrived');
  assert.deepEqual([...board.written.keys()], []);
  manifestReady.resolve();
  const manifest = await loadUsbManifest(packagedFetch);
  assert.deepEqual(await installing, { restarted: true, version: manifest.version, qcPreserved: false });
  assert.equal(board.erases, 1);
  assert.deepEqual([...board.written.keys()], offsets);
  assert.deepEqual(board.reads, [0x8000, 0, 0x10000, 0x150000, 0x1b0000, 0x200000, nvsAddress]);
  assert.equal(board.opened, false);
});

test('force install erases newer or unreported firmware and restores only the completed QC result', { timeout: 8000 }, async () => {
  const board = new EspUsbDevice(deviceFlash({
    app0: application(''), app1: application('V99.0.0'), nvs: qcNvs({ moved: true }),
  }), { allowWrite: true });
  const environment = androidHost(board);
  environment.usb.getDevices = async () => [board];
  const qcStorage = qcBackupStorage();
  const result = await usb.installUsbFirmware({ environment, fetchFile: packagedFetch, qcStorage });
  assert.equal(result.qcPreserved, true);
  assert.equal(board.erases, 1);
  assert.deepEqual([...board.written.keys()], [nvsAddress, ...offsets]);
  const nvs = board.flash.subarray(nvsAddress, nvsAddress + nvsSize);
  assert.deepEqual(nvs.subarray(128, 128 + completedQc.length), completedQc);
  assert.ok(nvs.includes('bpx_factory_qc'));
  assert.ok(nvs.includes('result'));
  assert.ok(nvs.subarray(192).every(byte => byte === 0xff));
  for (const erased of ['started', 'settings', 'brightness']) assert.ok(!nvs.includes(erased));
  assert.ok(board.flash.subarray(0x200000).every(byte => byte === 0xff));
  assert.equal(qcStorage.backups.size, 0);
});

test('force install treats started, uncommitted, erased and invalid QC entries as incomplete', async () => {
  const invalid = Buffer.from(completedQc);
  invalid[5] = 0xff;
  const port = { connected: true, getInfo: () => ({ usbVendorId: 0x303a, usbProductId: 0x1001 }) };
  const serial = new EventTarget();
  serial.getPorts = async () => [port];
  serial.requestPort = () => assert.fail('The board is already authorized');
  for (const nvs of [qcNvs({ result: null }), qcNvs({ indexed: false }), qcNvs({ erased: true }),
    qcNvs({ result: invalid }), qcNvs({ corrupt: true })]) {
    const { calls, loadTools } = serialDevice({ flash: deviceFlash({ nvs }) });
    const result = await usb.installUsbFirmware({ environment: { serial }, loadTools, fetchFile: packagedFetch });
    assert.equal(result.qcPreserved, false);
    const write = calls.find(call => call.fileArray);
    assert.equal(write.eraseAll, true);
    assert.deepEqual(write.fileArray.map(image => image.address), offsets);
  }
});

test('force install keeps the QC backup if writing is interrupted and restores it on retry', { timeout: 8000 }, async () => {
  const board = new EspUsbDevice(deviceFlash({ nvs: qcNvs() }), { allowWrite: true });
  const environment = androidHost(board);
  environment.usb.getDevices = async () => [board];

  await assert.rejects(usb.installUsbFirmware({ environment, fetchFile: packagedFetch, qcStorage: null }), /無法備份.*QC/);
  assert.equal(board.erases, 0);

  const qcStorage = qcBackupStorage();
  board.failWriteAt = nvsAddress;
  await assert.rejects(usb.installUsbFirmware({ environment, fetchFile: packagedFetch, qcStorage }), /Cable removed/);
  assert.equal(board.erases, 1);
  assert.equal(qcStorage.backups.size, 1);
  assert.ok(board.flash.subarray(nvsAddress, nvsAddress + nvsSize).every(byte => byte === 0xff));

  const otherPort = { connected: true, mac: '00:11:22:33:44:55',
    getInfo: () => ({ usbVendorId: 0x303a, usbProductId: 0x1001 }) };
  const serial = new EventTarget();
  serial.getPorts = async () => [otherPort];
  serial.requestPort = () => assert.fail('The other board is already authorized');
  const { loadTools } = serialDevice();
  const other = await usb.installUsbFirmware({ environment: { serial }, loadTools, fetchFile: packagedFetch, qcStorage });
  assert.equal(other.qcPreserved, false);
  assert.equal(qcStorage.backups.size, 1);

  board.failWriteAt = undefined;
  board.flash[0x8000] = 0; // A failed write can also leave the partition table unreadable.
  const result = await usb.installUsbFirmware({ environment, fetchFile: packagedFetch, qcStorage });
  assert.equal(result.qcPreserved, true);
  assert.equal(board.erases, 2);
  assert.deepEqual(board.written.get(nvsAddress).subarray(128, 128 + completedQc.length), completedQc);
  assert.equal(qcStorage.backups.size, 0);
});

test('direct BPX PRO install rejects a BPX application in either OTA slot', { timeout: 8000 }, async () => {
  const bpx = await readFile(new URL('../firmware/bpx/BRD_BPX_USB_V1.5.2.bin', import.meta.url));
  const bpxApp = bpx.subarray(0x10000, 0x10000 + 320);
  for (const slot of ['app0', 'app1']) {
    const board = new EspUsbDevice(deviceFlash({ [slot]: bpxApp }), { allowWrite: true });
    const environment = androidHost(board);
    environment.usb.getDevices = async () => [board];
    await assert.rejects(usb.installUsbFirmware({ environment, fetchFile: packagedFetch }), /無法辨識為 BPX PRO/);
    assert.equal(board.erases, 0);
    assert.equal(board.written.size, 0);
    assert.equal(board.opened, false);
  }
});

test('direct BPX PRO install asks before overwriting an unidentified board and writes only when confirmed', { timeout: 8000 }, async () => {
  const bpx = await readFile(new URL('../firmware/bpx/BRD_BPX_USB_V1.5.2.bin', import.meta.url));
  const bpxApp = bpx.subarray(0x10000, 0x10000 + 320);
  const declined = new EspUsbDevice(deviceFlash({ app0: bpxApp }), { allowWrite: true });
  const environment = androidHost(declined);
  environment.usb.getDevices = async () => [declined];
  const asked = [];
  await assert.rejects(usb.installUsbFirmware({
    environment, fetchFile: packagedFetch, confirmUnverified: reason => { asked.push(reason); return false; },
  }), { name: 'AbortError' });
  assert.equal(asked.length, 1);
  assert.match(asked[0], /無法辨識為 BPX PRO/);
  assert.equal(declined.erases, 0);
  assert.equal(declined.written.size, 0);
  assert.equal(declined.opened, false);

  const forced = new EspUsbDevice(deviceFlash({ app0: bpxApp }), { allowWrite: true });
  const forcedHost = androidHost(forced);
  forcedHost.usb.getDevices = async () => [forced];
  const manifest = await loadUsbManifest(packagedFetch);
  assert.deepEqual(await usb.installUsbFirmware({
    environment: forcedHost, fetchFile: packagedFetch, confirmUnverified: async () => true,
  }), { restarted: true, version: manifest.version, qcPreserved: false });
  assert.equal(forced.erases, 1);
  assert.deepEqual([...forced.written.keys()], offsets);

  const unreadable = new EspUsbDevice(deviceFlash({ app0: bpxApp }), { allowWrite: true, rejectRead: true });
  const unreadableHost = androidHost(unreadable);
  unreadableHost.usb.getDevices = async () => [unreadable];
  await assert.rejects(usb.installUsbFirmware({
    environment: unreadableHost, fetchFile: packagedFetch,
    confirmUnverified: () => assert.fail('A read failure is not an identification problem'),
  }), /Cable removed/);
  assert.equal(unreadable.erases, 0);
});

test('direct USB install resumes on re-enumeration without another chooser', { timeout: 5000 }, async () => {
  const first = { connected: true, getInfo: () => ({ usbVendorId: 0x303a, usbProductId: 0x1001 }) };
  const second = { ...first };
  const serial = new EventTarget();
  let ports = [first];
  serial.getPorts = async () => ports;
  serial.requestPort = () => assert.fail('The reconnected device is already authorized');
  const attempts = [];
  const { calls, loadTools } = serialDevice({
    flash: deviceFlash(),
    onConnect(port) {
      attempts.push(port);
      if (port === first) {
        first.connected = false;
        ports = [];
        serial.dispatchEvent(Object.assign(new Event('disconnect'), { port: first }));
        throw new DOMException('Board reset', 'NetworkError');
      }
      ports = [second];
    },
  });
  const result = await usb.installUsbFirmware({
    environment: { serial }, loadTools, fetchFile: packagedFetch, signal: AbortSignal.timeout(1500),
    onStage(stage) {
      if (stage !== 'waiting') return;
      setImmediate(() => {
        // The connect event can arrive before a refreshed device list includes the port.
        serial.dispatchEvent(Object.assign(new Event('connect'), { port: second }));
      });
    },
  });
  assert.deepEqual(attempts, [first, second]);
  assert.equal(result.restarted, true);
  const writes = calls.filter(call => call.fileArray);
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].fileArray.map(part => part.address), offsets);
});

test('direct USB install requests first-time desktop permission for the Espressif device only', { timeout: 5000 }, async () => {
  const serial = new EventTarget();
  serial.getPorts = async () => [{ connected: true, getInfo: () => ({ usbVendorId: 0x10c4, usbProductId: 0xea60 }) }];
  const device = serialDevice();
  const requests = [];
  serial.requestPort = async options => {
    requests.push(options);
    return { connected: true, getInfo: () => ({ usbVendorId: 0x303a, usbProductId: 0x1001 }) };
  };
  const result = await usb.installUsbFirmware({ environment: { serial }, loadTools: device.loadTools, fetchFile: packagedFetch });
  assert.deepEqual(requests, [{ filters: [{ usbVendorId: 0x303a, usbProductId: 0x1001 }] }]);
  assert.equal(result.restarted, true);
});

test('canceling a direct USB install before writing restores normal boot', async () => {
  const serial = new EventTarget();
  const port = { connected: true, getInfo: () => ({ usbVendorId: 0x303a, usbProductId: 0x1001 }) };
  serial.getPorts = async () => [port];
  serial.requestPort = () => assert.fail('The board is already authorized');
  const { calls, loadTools } = serialDevice();
  const abort = new AbortController();
  await assert.rejects(usb.installUsbFirmware({
    environment: { serial }, loadTools, fetchFile: packagedFetch, signal: abort.signal,
    onStage(stage) { if (stage === 'preparing') abort.abort(); },
  }), { name: 'AbortError' });
  assert.deepEqual(calls.filter(call => !Array.isArray(call)), ['connect', 'hard_reset', 'disconnect']);
});

test('direct USB install keeps the chip identity across a reconnect after ROM sync', async () => {
  const getInfo = () => ({ usbVendorId: 0x303a, usbProductId: 0x1001 });
  const first = { connected: true, getInfo, mac: '00:11:22:33:44:55' };
  const other = { connected: true, getInfo, mac: '00:11:22:33:44:56' };
  const serial = new EventTarget();
  let ports = [first];
  serial.getPorts = async () => ports;
  serial.requestPort = () => assert.fail('The board is already authorized');
  const { calls, loadTools } = serialDevice();
  await assert.rejects(usb.installUsbFirmware({
    environment: { serial }, loadTools, fetchFile: packagedFetch,
    onStage(stage) {
      if (stage === 'preparing' && first.connected) {
        first.connected = false;
        ports = [];
        serial.dispatchEvent(Object.assign(new Event('disconnect'), { port: first }));
      }
      if (stage === 'waiting') ports = [other];
    },
  }), /原本要燒錄的 BPX PRO/);
  assert.deepEqual(calls.filter(call => !Array.isArray(call)), ['connect', 'disconnect', 'connect', 'disconnect']);
});
