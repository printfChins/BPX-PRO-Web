import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

test('firmware updates are offered only for a strictly newer compatible release', async () => {
  const { firmwareUpdateState } = await import('../release.mjs');
  assert.equal(firmwareUpdateState('V1.9.9', 'V1.10.0'), 'available');
  assert.equal(firmwareUpdateState('V1.0.3', '1.0.3'), 'current');
  assert.equal(firmwareUpdateState('V2.0.0', 'V1.99.99'), 'ahead');
  assert.equal(firmwareUpdateState('not a version', 'V1.0.3'), 'unknown');
  assert.equal(firmwareUpdateState(null, 'V1.0.3'), 'unknown');
  assert.equal(firmwareUpdateState(null, 'V1.0.3', { taggedLegacyBle: true }), 'available');
  assert.equal(firmwareUpdateState(null, 'V1.0.2', { taggedLegacyBle: true }), 'unknown');
  assert.equal(firmwareUpdateState('V1.0.2', 'V1.0.3-beta'), 'unknown');
});

test('BLE fetches only the published application and verifies its hash, target and version', async () => {
  const { loadReleaseApplication } = await import('../release.mjs');
  const image = new Uint8Array(320);
  const header = new DataView(image.buffer);
  image.set([0xe9, 1]);
  header.setUint16(12, 5, true);
  header.setUint32(28, 288, true);
  header.setUint32(32, 0xabcd5432, true);
  image.set(Buffer.from('V1.0.3'), 48);
  image.set(Buffer.from('BRD_BPX_PRO_IDF'), 80);
  image.set(Buffer.from('BRD_BPX_PRO_C3_V1'), 288);
  const application = {
    file: 'BRD_BPX_PRO_IDF.bin', address: 0x10000, size: image.length,
    sha256: createHash('sha256').update(image).digest('hex'),
  };
  const manifest = {
    version: 'V1.0.3', target: 'BRD_BPX_PRO_C3_V1', chip: 'ESP32-C3',
    parts: [
      { file: 'bootloader.bin', address: 0x0, size: 16, sha256: '0'.repeat(64) },
      { file: 'partition-table.bin', address: 0x8000, size: 16, sha256: '0'.repeat(64) },
      { file: 'ota_data_initial.bin', address: 0xe000, size: 16, sha256: '0'.repeat(64) },
      application,
    ],
  };
  const fetched = [];
  const fetchFile = async url => { fetched.push(url.pathname); return new Response(image); };
  assert.deepEqual(await loadReleaseApplication(manifest, { fetchFile }), image);
  assert.equal(fetched.length, 1);
  assert.match(fetched[0], /\/firmware\/bpx-pro\/BRD_BPX_PRO_IDF\.bin$/);
  await assert.rejects(loadReleaseApplication({ ...manifest, version: 'V1.0.4' }, { fetchFile }), /版本/);
  application.sha256 = '0'.repeat(64);
  await assert.rejects(loadReleaseApplication(manifest, { fetchFile }), /校驗/);
});

function settingsPeripheral({ paletteSupported = true, rejectedId, bpx = false, bpxExtras = true } = {}) {
  const device = new EventTarget();
  const response = new EventTarget();
  const requests = [];
  const parameters = new Map(bpx
    ? [[1, 1], [2, 2400], [3, 27], [4, 0], [5, 325], [6, 2500], [7, 115], [8, 1]]
    : [[3, 23], [4, 0], [5, 90], [6, 75], [7, 2075], [8, 1]]);
  const colors = [0, 0x1234, 0xffff, 0x70a0, 0x4567, 0xabcdef & 0xffff, 0x0099];
  const parameterDraft = new Map();
  const colorDraft = new Map();

  function publish(cmd, seq, status, param, body = () => {}) {
    const bytes = new Uint8Array(20);
    bytes.set([0xc2, 1, cmd, seq, status, param]);
    response.value = new DataView(bytes.buffer);
    body(response.value);
    response.dispatchEvent(new Event('characteristicvaluechanged'));
  }

  response.startNotifications = async () => response;
  response.readValue = async () => response.value;
  const views = bpx ? { c7570005: () => new TextEncoder().encode('V1.5.2') } : {
    c7570005: () => Uint8Array.of(parameters.get(5), parameters.get(6), 0, 0),
    c7570006: () => Uint8Array.of(parameters.get(7) & 255, parameters.get(7) >> 8, 0, 0),
    c7570007: () => Uint8Array.of(parameters.get(8), 0),
  };
  if (bpx && bpxExtras) {
    for (const [suffix, id] of [['8', 5], ['9', 6], ['a', 7], ['b', 8]]) {
      views[`c757000${suffix}`] = () => {
        const value = new DataView(new ArrayBuffer(4));
        value.setUint16(0, parameters.get(id), true);
        value.setUint16(2, parameterDraft.get(id) ?? 0, true);
        return new Uint8Array(value.buffer);
      };
    }
  }
  const request = {
    async writeValueWithResponse(bytes) {
      assert.equal(bytes.length, 8);
      const [magic, version, command, sequence, parameter, lo, hi, top] = bytes;
      assert.equal(magic, 0xc1);
      assert.equal(version, 1);
      assert.equal(top, 0);
      const value = lo | (hi << 8);
      requests.push([command, parameter, value]);
      switch (command) {
        case 1:
          publish(command, sequence, 0, parameter, data => {
            if (bpx) {
              data.setUint8(7, parameters.get(1));
              data.setUint16(8, parameters.get(2), true);
            }
            data.setUint8(10, parameters.get(4));
            data.setUint8(15, parameters.get(3));
          });
          return;
        case 2:
        case 0x11:
          if (parameter === rejectedId) {
            publish(command, sequence, 7, parameter);
          } else {
            (command === 2 ? parameterDraft : colorDraft).set(parameter, value);
            publish(command, sequence, 0, parameter);
          }
          return;
        case 3:
        case 0x12:
          publish(command, sequence, 1, parameter);
          queueMicrotask(() => {
            if (command === 3) {
              for (const [id, next] of parameterDraft) parameters.set(id, next);
            } else {
              for (const [id, next] of colorDraft) colors[id] = next;
            }
            publish(command, sequence, 2, parameter);
          });
          return;
        case 5:
        case 0x13:
          (command === 5 ? parameterDraft : colorDraft).clear();
          publish(command, sequence, 0, parameter);
          return;
        case 0x10:
          if (!paletteSupported) { publish(command, sequence, 5, parameter); return; }
          publish(command, sequence, 0, parameter, data => {
            data.setUint8(6, colors.length);
            data.setUint8(7, 1);
            for (let index = 0; index < 6 && parameter + index < colors.length; ++index) {
              data.setUint16(8 + index * 2, colors[parameter + index], true);
            }
          });
          return;
        case 0x15:
          publish(command, sequence, 5, parameter);
          return;
        default: throw new Error(`Unexpected settings operation ${command}`);
      }
    },
  };
  device.gatt = {
    connected: true,
    async getPrimaryService(uuid) {
      assert.equal(uuid, 'c7570001-9040-4c7b-87b1-086ef858ace7');
      return {
        async getCharacteristic(characteristic) {
          const key = characteristic.slice(0, 8);
          if (key === 'c7570002') return request;
          if (key === 'c7570003') return response;
          if (views[key]) return { readValue: async () => new DataView(views[key]().buffer) };
          throw new DOMException('Unknown characteristic', 'NotFoundError');
        },
      };
    },
  };
  return { device, requests, parameters, colors };
}

test('settings read effective values and commit multiple edits only after the final acknowledgement', async () => {
  const { SettingsClient } = await import('../settings.mjs');
  const { device, requests, parameters } = settingsPeripheral();
  const client = await SettingsClient.connect(device);
  assert.deepEqual(await client.readSettings(), new Map([[3, 23], [5, 90], [6, 75], [7, 2075]]));
  await assert.rejects(client.saveParameters([[4, 1]]), /範圍/);
  await assert.rejects(client.saveParameters([[8, 0]]), /範圍/);
  await client.saveParameters([[5, 60], [7, 3000]]);
  assert.equal(parameters.get(5), 60);
  assert.equal(parameters.get(7), 3000);
  assert.deepEqual(requests.slice(1), [[5, 0, 0], [2, 5, 60], [2, 7, 3000], [3, 0, 0]]);
});

test('BPX BLE settings read the active values and save edits with the BPX parameter IDs', async () => {
  const { SettingsClient } = await import('../settings.mjs');
  const { device, requests } = settingsPeripheral({ bpx: true });
  const client = await SettingsClient.connect(device, { bpx: true });
  const original = new Map([[1, 1], [2, 2400], [3, 27], [4, 0], [5, 325], [6, 2500], [7, 115], [8, 1]]);
  assert.deepEqual(await client.readSettings(), original);

  await assert.rejects(client.saveParameters([[7, 1001]]), /範圍/);
  const edits = [[2, 4500], [5, 550], [6, 3400], [7, 125], [8, 0]];
  await client.saveParameters(edits);
  assert.deepEqual(await client.readSettings(), new Map([...original, ...edits]));
  assert.deepEqual(requests, [[1, 0, 0], [5, 0, 0], ...edits.map(([id, value]) => [2, id, value]),
    [3, 0, 0], [1, 0, 0]]);
});

test('BPX BLE settings expose the four base parameters on older firmware', async () => {
  const { SettingsClient } = await import('../settings.mjs');
  const { device } = settingsPeripheral({ bpx: true, bpxExtras: false });
  const client = await SettingsClient.connect(device, { bpx: true });
  assert.deepEqual(await client.readSettings(), new Map([[1, 1], [2, 2400], [3, 27], [4, 0]]));
});

test('a legacy BLE palette can still be edited without scene overrides', async () => {
  const { SettingsClient } = await import('../settings.mjs');
  const { device } = settingsPeripheral();
  const client = await SettingsClient.connect(device);
  assert.equal(await client.readPaletteOverrides(12), null);
  await client.savePalette([[5, 0x07e0]]);
  assert.equal((await client.readPalette(7, 1))[5], 0x07e0);
});

test('the palette reads all RGB565 chunk entries, then saves changes independently', async () => {
  const { SettingsClient } = await import('../settings.mjs');
  const { device, requests, colors } = settingsPeripheral();
  const client = await SettingsClient.connect(device);
  assert.deepEqual(Array.from(await client.readPalette(colors.length, 1)), colors);
  await client.savePalette([[0, 0xffff], [6, 0x1234]]);
  assert.equal(colors[0], 0xffff);
  assert.equal(colors[1], 0x1234);
  assert.equal(colors[6], 0x1234);
  assert.deepEqual(requests, [[0x10, 0, 0], [0x10, 6, 0], [0x13, 0, 0],
    [0x11, 0, 0xffff], [0x11, 6, 0x1234], [0x12, 0, 0]]);
});

test('a rejected parameter save discards partial staging and older firmware can still read settings', async () => {
  const { SettingsClient } = await import('../settings.mjs');
  const { device, requests, parameters } = settingsPeripheral({ paletteSupported: false, rejectedId: 7 });
  const client = await SettingsClient.connect(device);
  assert.equal(await client.readPalette(7, 1), null);
  assert.equal((await client.readSettings()).get(7), 2075);
  await assert.rejects(client.saveParameters([[5, 60], [7, 3000]]), /範圍/);
  assert.equal(parameters.get(5), 90);
  assert.deepEqual(requests.slice(2), [[5, 0, 0], [2, 5, 60], [2, 7, 3000], [5, 0, 0]]);
});
