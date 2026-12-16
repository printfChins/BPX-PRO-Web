import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import {
  BPX_TARGET, inspectBpxImage, inspectBpxUsbDevice, listBpxFirmware, loadBpxFirmware, loadLatestBpxUsbFirmware,
  normalizeBpxFirmware,
} from '../bpx/firmware.mjs';
import { flashBpxUsb } from '../bpx/transport.mjs';
import { md5 } from '../md5.mjs';

const flashSize = 4 * 1024 * 1024;
const appAddress = 0x10000;
const encoder = new TextEncoder();

function image({ target = BPX_TARGET, project = 'arduino-lib-builder', version = 'V1.5.2', displayVersion } = {}) {
  const bytes = new Uint8Array(416);
  const view = new DataView(bytes.buffer);
  bytes.set([0xe9, 1]);
  view.setUint16(12, 5, true);
  view.setUint32(28, 368, true);
  view.setUint32(32, 0xabcd5432, true);
  bytes.set(encoder.encode(version), 48);
  bytes.set(encoder.encode(project), 80);
  bytes.set(encoder.encode(target), 288);
  if (displayVersion) bytes.set(encoder.encode(`FW VER ${displayVersion}`), 332);
  bytes[415] = bytes.subarray(32, 400).reduce((checksum, byte) => checksum ^ byte, 0xef);
  return bytes;
}

function complete(app = image()) {
  const bytes = new Uint8Array(flashSize).fill(0xff);
  bytes.set(image(), 0);
  bytes.set(app, appAddress);
  const table = new DataView(bytes.buffer, 0x8000, 0xc00);
  const partitions = [
    [1, 2, 0x9000, 0x5000], [1, 0, 0xe000, 0x2000], [0, 0x10, appAddress, 0x1f0000],
    [0, 0x11, 0x200000, 0x1f0000], [1, 3, 0x3f0000, 0x10000],
  ];
  partitions.forEach(([type, subtype, address, size], index) => {
    const offset = index * 32;
    table.setUint16(offset, 0x50aa, true);
    table.setUint8(offset + 2, type);
    table.setUint8(offset + 3, subtype);
    table.setUint32(offset + 4, address, true);
    table.setUint32(offset + 8, size, true);
    table.setUint32(offset + 28, 0, true);
  });
  return bytes;
}

const pro = () => image({ target: 'BRD_BPX_PRO_C3_V1', project: 'BRD_BPX_PRO_IDF' });
const readFrom = bytes => async (address, length) => bytes.slice(address, address + length);

function serialFixture(installed) {
  let digest;
  const writes = [];
  const serial = new EventTarget();
  const port = { getInfo: () => ({ usbVendorId: 0x303a, usbProductId: 0x1001 }) };
  serial.getPorts = async () => [port];
  serial.requestPort = () => assert.fail('A matching authorized port should be reused');
  class Transport {
    async read() { return digest; }
    async setRTS() {}
    async setDTR() {}
    async disconnect() {}
  }
  class ESPLoader {
    chip = { CHIP_NAME: 'ESP32-C3', readMac: async () => '00:00:00:00:00:01' };
    async main() {}
    async detectFlashSize() { return '4MB'; }
    async readFlash(address, length) {
      const bytes = installed.subarray(address, address + length);
      digest = md5(bytes);
      return bytes;
    }
    async writeFlash(options) { writes.push(options); }
    async after(mode) { assert.equal(mode, 'hard_reset'); }
  }
  return { writes, environment: { serial }, loadTools: async () => ({ Transport, ESPLoader }) };
}

test('BPX accepts a valid application for BLE and a full image for USB', () => {
  assert.equal(inspectBpxImage(image(), 'ble').target, BPX_TARGET);
  assert.equal(inspectBpxImage(complete(), 'usb').target, BPX_TARGET);
  assert.throws(() => inspectBpxImage(image(), 'usb'), /4 MB/);
  assert.throws(() => inspectBpxImage(complete(), 'ble'), /OTA/);
  const damaged = image();
  damaged[351] = 3;
  assert.throws(() => inspectBpxImage(damaged, 'ble'), /校驗/);
  const withDigest = new Uint8Array(448);
  withDigest.set(image());
  withDigest[23] = 1;
  assert.equal(inspectBpxImage(withDigest, 'ble').target, BPX_TARGET);
  assert.throws(() => inspectBpxImage(withDigest.subarray(0, -1), 'ble'), /校驗/);
});

test('BPX rejects PRO images, mixed boot slots and unidentified ESP32-C3 applications', () => {
  assert.throws(() => inspectBpxImage(pro(), 'ble'), /BPX/);
  assert.throws(() => inspectBpxImage(complete(pro()), 'usb'), /BPX/);
  assert.throws(() => inspectBpxImage(image({ target: 'IR_TEST' }), 'ble'), /BPX/);
  const mixed = complete();
  mixed.set(pro(), 0x200000);
  assert.throws(() => inspectBpxImage(mixed, 'usb'), /BPX/);
});

test('USB preflight distinguishes BPX, an empty ESP32-C3, and a PRO boot slot', async () => {
  assert.equal((await inspectBpxUsbDevice(readFrom(complete()))).version, 'V1.5.2');
  assert.equal((await inspectBpxUsbDevice(readFrom(new Uint8Array(flashSize).fill(0xff)))).blank, true);
  await assert.rejects(() => inspectBpxUsbDevice(readFrom(complete(pro()))), /BPX/);
  const mixed = complete();
  mixed.set(pro(), 0x200000);
  await assert.rejects(() => inspectBpxUsbDevice(readFrom(mixed)), /BPX/);
});

test('USB writes a single verified four-megabyte image at zero only for the BPX family', async () => {
  const bytes = complete();
  const accepted = serialFixture(bytes);
  const versions = [];
  assert.deepEqual(await flashBpxUsb(Promise.resolve(bytes), {
    ...accepted, onDevice: device => versions.push(device.version), signal: AbortSignal.timeout(5000),
  }), { restarted: true });
  assert.deepEqual(versions, ['V1.5.2']);
  assert.equal(accepted.writes.length, 1);
  const [write] = accepted.writes;
  assert.equal(write.eraseAll, true);
  assert.equal(write.flashMode, 'keep');
  assert.deepEqual(write.fileArray, [{ address: 0, data: bytes }]);

  const rejected = serialFixture(complete(pro()));
  await assert.rejects(() => flashBpxUsb(Promise.resolve(bytes), {
    ...rejected, signal: AbortSignal.timeout(5000),
  }), /BPX PRO/);
  assert.deepEqual(rejected.writes, []);
});

test('BPX USB rejects a board with an erased partition table and a remaining PRO image', async () => {
  const bytes = complete();
  for (const address of [0x150000, 0x1b0000, 0x200000]) {
    const installed = new Uint8Array(flashSize).fill(0xff);
    installed.set(pro(), address);
    const board = serialFixture(installed);
    await assert.rejects(() => flashBpxUsb(bytes, {
      ...board, signal: AbortSignal.timeout(5000),
    }), /分區/);
    assert.deepEqual(board.writes, []);
  }
});

test('BPX USB asks before overwriting a board it cannot identify and writes only when confirmed', async () => {
  const bytes = complete();
  const orphanPro = new Uint8Array(flashSize).fill(0xff);
  orphanPro.set(pro(), 0x200000);
  const boards = [
    [complete(pro()), /BPX PRO/],
    [complete(image({ target: 'IR_TEST' })), /無法識別為一代 BPX/],
    [orphanPro, /分區/],
  ];
  for (const [installed, reason] of boards) {
    const declined = serialFixture(installed);
    const asked = [];
    await assert.rejects(() => flashBpxUsb(Promise.resolve(bytes), {
      ...declined, signal: AbortSignal.timeout(5000),
      confirmUnverified: message => { asked.push(message); return false; },
    }), { name: 'AbortError' });
    assert.equal(asked.length, 1);
    assert.match(asked[0], reason);
    assert.deepEqual(declined.writes, []);

    const forced = serialFixture(installed);
    const devices = [];
    assert.deepEqual(await flashBpxUsb(Promise.resolve(bytes), {
      ...forced, signal: AbortSignal.timeout(5000), confirmUnverified: async () => true,
      onDevice: device => devices.push(device),
    }), { restarted: true });
    assert.deepEqual(devices, [{ blank: false, version: null, unverified: true }]);
    assert.deepEqual(forced.writes.map(write => write.fileArray), [[{ address: 0, data: bytes }]]);
  }
});

test('a failed USB read is never offered as a forced flash', async () => {
  const board = serialFixture(complete(pro()));
  const { Transport, ESPLoader } = await board.loadTools();
  class Unreadable extends ESPLoader {
    async readFlash() { throw new DOMException('Cable removed', 'NetworkError'); }
  }
  await assert.rejects(() => flashBpxUsb(Promise.resolve(complete()), {
    ...board, loadTools: async () => ({ Transport, ESPLoader: Unreadable }), signal: AbortSignal.timeout(5000),
    confirmUnverified: () => assert.fail('A read failure is not an identification problem'),
  }), /Cable removed/);
  assert.deepEqual(board.writes, []);
});

const manifest = (...files) => ({ target: BPX_TARGET, files });

test('the website catalog orders local BPX files numerically and rejects invalid configuration', () => {
  const configured = manifest(
    { file: 'BRD_BPX_OTA_V1.9.bin', kind: 'ble' },
    { file: 'BRD_BPX_OTA_V1.10.bin', kind: 'ble' },
    { file: 'BRD_BPX_USB_V1.5.2.bin', kind: 'usb' },
  );
  const entries = normalizeBpxFirmware(configured);
  assert.deepEqual(entries.map(({ kind, version }) => [kind, version]), [
    ['ble', 'V1.10'], ['ble', 'V1.9'], ['usb', 'V1.5.2'],
  ]);
  assert.throws(() => normalizeBpxFirmware({ ...configured, target: 'BRD_BPX_PRO_C3_V1' }), /清單/);
  assert.throws(() => normalizeBpxFirmware(manifest({ file: '../outside.bin', kind: 'usb' })), /清單/);
  assert.throws(() => normalizeBpxFirmware(manifest({ file: 'p.bin', kind: 'usb' }, { file: 'P.bin', kind: 'ble' })), /清單/);
});

test('the BPX catalog lists and validates every hosted firmware image', async () => {
  const directory = new URL('../firmware/bpx/', import.meta.url);
  const manifestUrl = new URL('manifest.json', directory);
  const configured = JSON.parse(await readFile(manifestUrl, 'utf8'));
  const files = (await readdir(directory)).filter(file => file.endsWith('.bin'));
  let pendingChecks = 0;
  const fetchFile = async (url, { method }) => {
    assert.equal(new URL('.', url).href, directory.href);
    if (url.href === manifestUrl.href) {
      return Response.json({
        ...configured, files: [...configured.files, { file: 'unpublished.bin', kind: 'usb' }],
      });
    }
    if (method === 'HEAD') {
      pendingChecks++;
      try {
        if (pendingChecks > 4) throw new TypeError('The server refused concurrent firmware checks');
        await new Promise(resolve => setImmediate(resolve));
        const file = decodeURIComponent(url.pathname.split('/').at(-1));
        return new Response(null, { status: files.includes(file) ? 200 : 404 });
      } finally {
        pendingChecks--;
      }
    }
    return new Response(await readFile(url));
  };
  const releases = await listBpxFirmware({ fetchFile });
  assert.deepEqual(releases.map(({ file }) => file).sort(), files.sort());
  assert.deepEqual([...new Set(releases.map(({ kind }) => kind))].sort(), ['ble', 'usb']);
  for (const release of releases) {
    assert.ok(release.version, release.file);
    assert.ok(release.sha256, release.file);
    await loadBpxFirmware(release, { fetchFile });
  }
});

test('local OTA verifies configured hashes and reads the firmware version from the image', async () => {
  const bytes = image({ version: '6671d0b', displayVersion: 'V1.5.2' });
  const [release] = normalizeBpxFirmware(manifest({
    file: 'BRD_BPX_OTA.bin', kind: 'ble', sha256: createHash('sha256').update(bytes).digest('hex'),
  }));
  assert.deepEqual(await loadBpxFirmware(release, { fetchFile: async () => new Response(bytes) }), {
    image: bytes, version: 'V1.5.2',
  });
  await assert.rejects(() => loadBpxFirmware(release, { fetchFile: async () => new Response(pro()) }), /校驗/);
  await assert.rejects(() => loadBpxFirmware({ file: release.file, kind: 'ble' }, {
    fetchFile: async () => new Response(pro()),
  }), /BPX PRO/);
  await assert.rejects(() => loadBpxFirmware({ file: 'BRD_BPX_OTA_V1.4.bin', kind: 'ble' }, {
    fetchFile: async () => new Response(bytes),
  }), /版本與檔名不符/);
});

test('direct BPX flashing prepares the latest USB release before opening a port', async () => {
  const bytes = complete(image({ version: '6671d0b', displayVersion: 'V1.10' }));
  const releases = normalizeBpxFirmware(manifest(
    { file: 'BRD_BPX_OTA_V2.bin', kind: 'ble' },
    { file: 'BRD_BPX_USB_V1.9.bin', kind: 'usb' },
    { file: 'BRD_BPX_USB_V1.10.bin', kind: 'usb' },
  ));
  const fetched = [];
  const ready = await loadLatestBpxUsbFirmware(releases, { fetchFile: async url => {
    fetched.push(String(url));
    return new Response(bytes);
  } });
  assert.equal(ready.version, 'V1.10');
  assert.deepEqual(ready.image, bytes);
  assert.equal(fetched.length, 1);
  assert.match(fetched[0], /\/firmware\/bpx\/BRD_BPX_USB_V1\.10\.bin$/);

  const corrupt = bytes.slice();
  corrupt[appAddress + 351] ^= 1;
  await assert.rejects(() => loadLatestBpxUsbFirmware(releases, {
    fetchFile: async () => new Response(corrupt),
  }), /校驗/);
});
