import assert from 'node:assert/strict';
import { test } from 'node:test';
import { connectUsbConfiguration as connect } from '../usb-settings.mjs';
import { BpxUsbPort } from './helpers/bpx-usb-port.mjs';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

class FakePort {
  requests = [];
  values = new Map([[3, 30], [5, 40], [6, 100], [7, 2048]]);
  draft = new Map();
  overrides = new Map([['2/42', 0x07e0]]);
  draftOverrides = new Map();
  controller;
  closed = 0;

  constructor(running = true) { this.running = running; }

  async open(options) {
    assert.equal(options.baudRate, 115200);
    this.readable = new ReadableStream({ start: controller => { this.controller = controller; } });
    this.writable = new WritableStream({ write: bytes => this.request(decoder.decode(bytes)) });
  }

  async close() {
    assert.equal(this.readable.locked, false);
    assert.equal(this.writable.locked, false);
    this.closed++;
  }

  request(line) {
    assert.match(line, /^\nBPX1>[0-9A-Fa-f]{16}\n$/);
    const [magic, wire, command, sequence, parameter, lo, hi, scene] = Buffer.from(line.slice(6, -1), 'hex');
    assert.equal(magic, 0xc1);
    assert.equal(wire, 1);
    this.requests.push(command);
    if (!this.running) return;

    const reply = new Uint8Array(20);
    reply.set([0xc2, 1, command, sequence, 0, parameter]);
    const response = new DataView(reply.buffer);
    const value = lo | hi << 8;
    switch (command) {
      case 0x30: reply.set(encoder.encode('V1.0.6'), 6); break;
      case 0x31:
        reply.set([this.values.get(5), this.values.get(6), 0, 0, this.values.get(3)], 6);
        response.setUint16(8, this.values.get(7), true);
        break;
      case 2: this.draft.set(parameter, value); break;
      case 3:
        reply[4] = 1;
        this.send(reply);
        for (const [id, v] of this.draft) this.values.set(id, v);
        reply[4] = 2;
        break;
      case 5: this.draft.clear(); break;
      case 0x13: this.draftOverrides = new Map(this.overrides); break;
      case 0x15: {
        const sceneOverrides = [...this.overrides].filter(([key]) => key.startsWith(`${scene}/`));
        reply.set([scene, sceneOverrides.length], 6);
        for (let slot = 0; slot < 4; slot++) {
          const entry = sceneOverrides[parameter * 4 + slot];
          const offset = 8 + slot * 3;
          reply[offset] = entry ? Number(entry[0].split('/')[1]) : 255;
          if (entry) response.setUint16(offset + 1, entry[1], true);
        }
        break;
      }
      case 0x16: this.draftOverrides.set(`${scene}/${parameter}`, value); break;
      case 0x17: this.draftOverrides.delete(`${scene}/${parameter}`); break;
      case 0x12: this.overrides = new Map(this.draftOverrides); reply[4] = 2; break;
      case 0x32: break;
      default: assert.fail(`Unexpected USB request ${command}`);
    }
    this.send(reply);
  }

  send(reply) {
    const frame = `I (12) brd: console output\r\nBPX1<${Buffer.from(reply).toString('hex')}\n`;
    this.controller.enqueue(encoder.encode(frame.slice(0, 27)));
    this.controller.enqueue(encoder.encode(frame.slice(27)));
  }
}

test('a running USB device reads and saves parameters through framed console data', async () => {
  const port = new FakePort();
  const session = await connect(port, { probeTimeout: 20 });
  try {
    assert.equal(session.version, 'V1.0.6');
    assert.deepEqual(await session.configuration.readSettings(), port.values);
    await session.configuration.saveParameters([[5, 70], [7, 2310]]);
    assert.equal(port.values.get(5), 70);
    assert.equal((await session.configuration.readSettings()).get(7), 2310);
  } finally {
    await session.disconnect();
  }
  assert.equal(port.closed, 1);
});

test('USB reads and atomically updates overrides for individual TFT scenes', async () => {
  const port = new FakePort();
  const session = await connect(port, { probeTimeout: 20 });
  try {
    assert.deepEqual(await session.configuration.readPaletteOverrides(3), [{ scene: 2, role: 42, value: 0x07e0 }]);
    await session.configuration.savePalette([], [{ scene: 2, role: 42, value: null }, { scene: 1, role: 15, value: 0xf800 }]);
    assert.deepEqual(await session.configuration.readPaletteOverrides(3), [{ scene: 1, role: 15, value: 0xf800 }]);
  } finally {
    await session.disconnect();
  }
});

test('a quiet legacy runtime releases the port so the ROM update path can open it', async () => {
  const port = new FakePort(false);
  assert.equal(await connect(port, { probeTimeout: 8, probeAttempts: 1 }), null);
  assert.equal(port.closed, 1);
  assert.deepEqual(port.requests, [0x30]);
});

test('the USB probe retries while a compatible firmware is starting', async () => {
  const port = new FakePort(false);
  const request = port.request.bind(port);
  port.request = line => {
    if (port.requests.length > 0) port.running = true;
    request(line);
  };
  const session = await connect(port, { probeTimeout: 8 });
  try {
    assert.equal(session.version, 'V1.0.6');
    assert.deepEqual(port.requests, [0x30, 0x30]);
    assert.equal(port.closed, 0);
  } finally {
    await session.disconnect();
  }
});

test('an application stream error is reported even without a physical disconnect event', async () => {
  const port = new FakePort();
  let disconnected;
  const observed = new Promise(resolve => { disconnected = resolve; });
  const session = await connect(port, { probeTimeout: 20, onDisconnect: disconnected });
  port.controller.error(new Error('USB read failed'));
  await observed;
  await assert.rejects(session.configuration.readSettings(), /USB read failed/);
  await session.disconnect();
  assert.equal(port.closed, 1);
});

test('a first-generation BPX reads every parameter over USB and can disable Bluetooth', async () => {
  const port = new BpxUsbPort();
  const session = await connect(port, { probeTimeout: 20, product: 'bpx' });
  try {
    assert.equal(session.version, 'V2.1.0');
    assert.equal(session.transfer, undefined);
    assert.deepEqual(await session.configuration.readSettings(), port.values);
    await session.configuration.saveParameters([[9, 1], [3, 40]]);
    assert.deepEqual(port.requests.slice(-4), [5, 2, 2, 3]);
    const saved = await session.configuration.readSettings();
    assert.equal(saved.get(9), 1);
    assert.equal(saved.get(3), 40);
    await assert.rejects(session.configuration.saveParameters([[9, 2]]), /範圍/);
  } finally {
    await session.disconnect();
  }
  assert.equal(port.requests.at(-1), 0x32);
  assert.equal(port.closed, 1);
});

test('each product page refuses the other generation over USB before any settings command', async () => {
  const bpx = new BpxUsbPort();
  await assert.rejects(connect(bpx, { probeTimeout: 20 }), /一代 BPX/);
  assert.deepEqual(bpx.requests, [0x30]);
  assert.equal(bpx.closed, 1);

  const pro = new FakePort();
  await assert.rejects(connect(pro, { probeTimeout: 20, product: 'bpx' }), /BPX PRO/);
  assert.deepEqual(pro.requests, [0x30]);
  assert.equal(pro.closed, 1);

  const garbled = new BpxUsbPort({ identity: 'BPX 2.1' });
  await assert.rejects(connect(garbled, { probeTimeout: 20, product: 'bpx' }), /一代 BPX 韌體版本/);
});

test('first-generation firmware without USB settings times out and releases the port', async () => {
  const port = new BpxUsbPort({ running: false });
  assert.equal(await connect(port, { probeTimeout: 8, probeAttempts: 1, product: 'bpx' }), null);
  assert.equal(port.closed, 1);
});
