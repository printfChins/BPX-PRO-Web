import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { md5 } from '../md5.mjs';
import { inspectFirmware, OtaClient } from '../ota.mjs';
import { connectBpxBluetooth } from '../bpx/transport.mjs';

function appImage(size = 321) {
  const bytes = new Uint8Array(size);
  const header = new DataView(bytes.buffer);
  bytes.set([0xe9, 1]);
  header.setUint16(12, 5, true);
  header.setUint32(28, size - 32, true);
  header.setUint32(32, 0xabcd5432, true);
  bytes.set(Buffer.from('1.0-test'), 48);
  bytes.set(Buffer.from('BRD_BPX_PRO_IDF'), 80);
  bytes.set(Buffer.from('BRD_BPX_PRO_C3_V1'), 288);
  return bytes;
}

// GATT is the hardware boundary. The simulated peripheral returns OTA v1 frames.
function peripheral({ flags = 0x0e, maxData = 14, dropOffset, dropNotification, failWriteAt, browserLimit = 246,
  disconnectAtEnd = false, target = 'BRD_BPX_PRO_C3_V1', version = null, legacyVersion, name } = {}) {
  const device = new EventTarget();
  device.name = name;
  const status = new EventTarget();
  const received = [];
  const commands = [];
  let session;
  let phase = 0;
  let total = 0;
  let expectedHash;
  let batched = false;
  status.readValue = async () => status.value;
  status.startNotifications = async () => status;

  async function write(packet, dataChannel) {
    const [op, id] = packet;
    assert.equal(dataChannel, op === 16);
    commands.push(op);
    const frame = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
    let result = 0;
    if (op === 2) {
      assert.equal(packet.length, 18);
      session = id;
      expectedHash = Buffer.from(packet.subarray(2)).toString('hex');
    } else if (op === 3) {
      assert.equal(id, session);
      total = frame.getUint32(2, true);
      phase = 1;
    } else if (op === 6) {
      assert.equal(id, session);
      if (phase === 1) batched = true;
      else result = 5;
    } else if (op === 16) {
      assert.equal(id, session);
      const offset = frame.getUint32(2, true);
      if (packet.length > browserLimit) throw new DOMException('GATT write failed', 'NetworkError');
      assert.ok(packet.length - 6 <= maxData);
      if (offset === dropOffset) {
        dropOffset = undefined;
        return;
      }
      if (phase !== 1) result = 5;
      else if (offset === failWriteAt) {
        phase = 3;
        batched = false;
        result = 8;
      } else if (offset === received.length) received.push(...packet.subarray(6));
      else result = 6;
      if (batched) return;
    } else if (op === 4) {
      assert.equal(id, session);
      assert.equal(received.length, total);
      assert.equal(createHash('md5').update(Buffer.from(received)).digest('hex'), expectedHash);
      if (disconnectAtEnd) {
        device.gatt.disconnect();
        return;
      }
      phase = 2;
    } else if (op === 5) {
      assert.equal(id, session);
      phase = total = received.length = 0;
    }

    const response = new DataView(new ArrayBuffer(20));
    for (const [index, value] of [op, id, result, phase].entries()) response.setUint8(index, value);
    response.setUint32(4, received.length, true);
    response.setUint32(8, total, true);
    response.setUint32(12, 0x1f0000, true);
    response.setUint16(16, maxData, true);
    response.setUint8(18, flags);
    response.setUint8(19, 1);
    status.value = response;
    if (op === dropNotification) dropNotification = undefined;
    else status.dispatchEvent(new Event('characteristicvaluechanged'));
  }

  const chars = {
    c7570011: { writeValueWithResponse: packet => write(packet, false) },
    c7570012: {
      properties: { writeWithoutResponse: true },
      writeValueWithResponse: packet => write(packet, true),
      writeValueWithoutResponse: packet => write(packet, true),
    },
    c7570013: status,
  };
  if (target !== null) {
    chars.c7570014 = { readValue: async () => new DataView(new TextEncoder().encode(target).buffer) };
  }
  if (version !== null) {
    chars.c7570015 = { readValue: async () => new DataView(new TextEncoder().encode(version).buffer) };
  }
  if (legacyVersion) {
    chars.c7570005 = { readValue: async () => new DataView(new TextEncoder().encode(legacyVersion).buffer) };
  }
  device.gatt = {
    connected: false,
    async connect() { this.connected = true; return this; },
    async getPrimaryService(uuid) {
      if (uuid === 'c7570001-9040-4c7b-87b1-086ef858ace7' && legacyVersion) {
        return { getCharacteristic: async () => chars.c7570005 };
      }
      if (uuid === 'c7570001-9040-4c7b-87b1-086ef858ace7') throw new DOMException('Missing', 'NotFoundError');
      assert.equal(uuid, 'c7570010-9040-4c7b-87b1-086ef858ace7');
      return { async getCharacteristic(uuid) {
        const characteristic = chars[uuid.split('-')[0]];
        if (!characteristic) throw new DOMException('Unknown characteristic', 'NotFoundError');
        return characteristic;
      } };
    },
    disconnect() {
      this.connected = false;
      device.dispatchEvent(new Event('gattserverdisconnected'));
    },
  };
  return { device, commands, received };
}

test('BPX verifies legacy BLE identity and uses the older packet acknowledgement mode', async () => {
  const { device, commands, received } = peripheral({ target: null, legacyVersion: 'V1.4.4', flags: 6 });
  const ota = await (await connectBpxBluetooth(device)).openOta();
  assert.equal(ota.firmwareVersion, 'V1.4.4');
  await assert.rejects(() => ota.update(appImage()), /BPX PRO/);
  assert.deepEqual(commands, []);

  const bytes = new Uint8Array(416);
  bytes.set(appImage(400));
  bytes.fill(0, 80, 112);
  bytes.set(Buffer.from('arduino-lib-builder'), 80);
  bytes.fill(0, 288, 320);
  bytes.set(Buffer.from('BRD_BPX_OTA_IMAGE_V1_C3'), 288);
  bytes[415] = bytes.subarray(32, 400).reduce((checksum, byte) => checksum ^ byte, 0xef);
  assert.equal((await ota.update(bytes)).phase, 2);
  assert.deepEqual(received, [...bytes]);
  assert.equal(commands.includes(6), false);
});

test('BPX rejects PRO and ambiguous Bluetooth identities before sending an OTA command', async () => {
  const pro = peripheral();
  const proLink = await connectBpxBluetooth(pro.device);
  await assert.rejects(() => proLink.openOta(), /型號/);
  assert.equal(pro.device.gatt.connected, true);
  assert.deepEqual(pro.commands, []);
  const unknown = peripheral({ target: null, name: 'BEYBLADE_TOOL01' });
  const unknownLink = await connectBpxBluetooth(unknown.device);
  await assert.rejects(() => unknownLink.openOta(), /無法確認/);
  assert.deepEqual(unknown.commands, []);
  const early = peripheral({ target: null, name: 'BEYBLADE_TOOL_BRD_01AB' });
  const earlyLink = await connectBpxBluetooth(early.device);
  assert.equal((await earlyLink.openOta()).firmwareVersion, null);
});

test('MD5 matches standard vectors and handles a partial final block', () => {
  for (const [input, digest] of [
    ['', 'd41d8cd98f00b204e9800998ecf8427e'],
    ['abc', '900150983cd24fb0d6963f7d28e17f72'],
    ['a'.repeat(56), '3b0c8ac703f828b04c6c197006d17218'],
  ]) assert.equal(Buffer.from(md5(Buffer.from(input))).toString('hex'), digest);
});

test('file inspection identifies the app and rejects incompatible images', () => {
  const image = appImage();
  assert.deepEqual(inspectFirmware(image), { version: '1.0-test', target: 'BRD_BPX_PRO_C3_V1' });
  for (const offset of [0, 12, 32, 80, 289, 305]) {
    const invalid = image.slice();
    invalid[offset] ^= 1;
    assert.throws(() => inspectFirmware(invalid));
  }
  const shortSegment = image.slice();
  new DataView(shortSegment.buffer).setUint32(28, 256, true);
  assert.throws(() => inspectFirmware(shortSegment));
  assert.throws(() => inspectFirmware(image.subarray(0, 35)));
  assert.throws(() => inspectFirmware(image.subarray(0, 305)));
  assert.throws(() => inspectFirmware(new Uint8Array(0x1f0001)));
});

test('a PRO project with only the previous shared OTA tag is rejected', () => {
  const image = appImage();
  image.fill(0, 288);
  image.set(Buffer.from('BRD_BPX_OTA_IMAGE_V1_C3'), 289);
  assert.throws(() => inspectFirmware(image), /BPX PRO/);
});

test('a PRO tag outside the image description does not establish the target', () => {
  const image = appImage();
  image.copyWithin(289, 288, 306);
  image[288] = 0;
  assert.throws(() => inspectFirmware(image), /BPX PRO/);
});

test('BLE devices with an unknown or missing target are disconnected before any OTA commands', async () => {
  for (const target of ['BRD_BPX_C3_V1', 'BRD_BPX_PRO_C3_V2', null]) {
    const { device, commands } = peripheral({ target });
    await assert.rejects(OtaClient.connect(device), /BPX PRO/);
    assert.equal(device.gatt.connected, false);
    assert.deepEqual(commands, []);
  }
});

test('BLE reads the installed firmware version and identifies tagged releases without a version characteristic', async () => {
  const current = await OtaClient.connect(peripheral({ version: 'V1.0.3' }).device);
  assert.equal(current.firmwareVersion, 'V1.0.3');
  const legacy = await OtaClient.connect(peripheral().device);
  assert.equal(legacy.firmwareVersion, null);
});

test('early PRO firmware without a version can still be updated, whichever way the browser reports it', async () => {
  // Bluefy 回報缺少的特徵時只丟出一般 Error。
  const bridged = peripheral();
  const service = await bridged.device.gatt.getPrimaryService('c7570010-9040-4c7b-87b1-086ef858ace7');
  bridged.device.gatt.getPrimaryService = async () => ({
    async getCharacteristic(uuid) {
      if (uuid.startsWith('c7570015')) throw new Error('Characteristic not found');
      return service.getCharacteristic(uuid);
    },
  });
  const client = await OtaClient.connect(bridged.device);
  assert.equal(client.firmwareVersion, null);
  assert.equal((await client.update(appImage())).phase, 2);
  assert.deepEqual(bridged.received, [...appImage()]);

  // 有完整特徵清單時不探測版本特徵。
  const listed = peripheral();
  const listedService = await listed.device.gatt.getPrimaryService('c7570010-9040-4c7b-87b1-086ef858ace7');
  const probed = [];
  listed.device.gatt.getPrimaryService = async () => ({
    async getCharacteristic(uuid) {
      probed.push(uuid.slice(0, 8));
      return listedService.getCharacteristic(uuid);
    },
    async getCharacteristics() {
      return Promise.all(['c7570011', 'c7570012', 'c7570013', 'c7570014'].map(async id =>
        Object.assign(await listedService.getCharacteristic(id), { uuid: `${id}-9040-4C7B-87B1-086EF858ACE7` })));
    },
  });
  assert.equal((await OtaClient.connect(listed.device)).firmwareVersion, null);
  assert.deepEqual(probed, []);

  // 空白或不是版本號的內容視為沒有版本。
  for (const version of ['', '\0\0\0', 'unknown']) {
    assert.equal((await OtaClient.connect(peripheral({ version }).device)).firmwareVersion, null);
  }
  assert.equal((await OtaClient.connect(peripheral({ version: 'V1.0.3\0' }).device)).firmwareVersion, 'V1.0.3');
});

test('other characteristic errors still stop the connection before any OTA command', async () => {
  const { device, commands } = peripheral();
  const service = await device.gatt.getPrimaryService('c7570010-9040-4c7b-87b1-086ef858ace7');
  device.gatt.getPrimaryService = async () => ({
    async getCharacteristic(uuid) {
      if (uuid.startsWith('c7570015')) throw new DOMException('Access denied', 'SecurityError');
      return service.getCharacteristic(uuid);
    },
  });
  await assert.rejects(OtaClient.connect(device), /Access denied/);
  assert.equal(device.gatt.connected, false);
  assert.deepEqual(commands, []);
});

test('batched transfer resends from the confirmed offset and reads a lost END notification', async () => {
  const image = appImage();
  const { device, commands, received } = peripheral({ dropOffset: 28, dropNotification: 4 });
  const client = await OtaClient.connect(device);
  const confirmed = [];
  const response = await client.update(image, { onProgress: offset => confirmed.push(offset) });
  assert.equal(response.phase, 2);
  assert.deepEqual(received, [...image]);
  assert.deepEqual(confirmed, [28, 196, 321]);
  assert.equal(commands.filter(op => op === 4).length, 1);
});

test('batch transfer falls back to default ATT payload when a browser rejects larger writes', async () => {
  const { device, received } = peripheral({ maxData: 238, browserLimit: 20 });
  const client = await OtaClient.connect(device);
  const image = appImage();
  assert.equal((await client.update(image)).phase, 2);
  assert.deepEqual(received, [...image]);
});

test('devices without batch support finish using application acknowledgments for each packet', async () => {
  const { device, commands, received } = peripheral({ flags: 0x06 });
  const client = await OtaClient.connect(device);
  const image = appImage();
  assert.equal((await client.update(image)).phase, 2);
  assert.equal(commands.includes(6), false);
  assert.deepEqual(received, [...image]);
});

test('insufficient power and an unavailable measurement window prevent BEGIN', async () => {
  for (const [flags, code] of [[0x0c, 3], [0x0a, 2]]) {
    const { device, commands } = peripheral({ flags });
    const client = await OtaClient.connect(device);
    let info;
    await assert.rejects(client.update(appImage(), { onInfo: state => { info = state; } }), { code });
    assert.equal(info.powerOkay, Boolean(flags & 2));
    assert.equal(info.ready, Boolean(flags & 4));
    assert.deepEqual(commands, [1]);
  }
});

test('a flash write failure during a batch survives the later session error', async () => {
  const { device, commands } = peripheral({ failWriteAt: 28 });
  const client = await OtaClient.connect(device);
  await assert.rejects(client.update(appImage()), { code: 8 });
  assert.equal(commands.at(-1), 5);
  assert.equal(commands.includes(4), false);
});

test('cancellation aborts the current session before END', async () => {
  const { device, commands, received } = peripheral();
  const client = await OtaClient.connect(device);
  const controller = new AbortController();
  await assert.rejects(client.update(appImage(), {
    signal: controller.signal,
    onProgress: () => controller.abort(),
  }), { name: 'AbortError' });
  assert.equal(commands.at(-1), 5);
  assert.equal(commands.includes(4), false);
  assert.equal(received.length, 0);
});

test('disconnection while verifying reports an unknown outcome', async () => {
  const { device } = peripheral({ disconnectAtEnd: true });
  const client = await OtaClient.connect(device);
  await assert.rejects(client.update(appImage()), { name: 'OtaOutcomeUnknown' });
});
