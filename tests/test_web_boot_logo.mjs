import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { crc32 } from 'node:zlib';
import {
  adjustToRgb565, BootLogoClient, BootLogoError, buildTimeline, decodeBootLogo, encodeBootLogo, encodeFrame,
  LOGO_MAX_FRAMES, LOGO_MAX_PLAY_MS, LOGO_PIXELS, rgb565, rgb565ToRgba,
} from '../boot-logo.mjs';
import { decodeGif, inspectGif, isGif } from '../gif-decoder.mjs';
import { connectUsbConfiguration } from '../usb-settings.mjs';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function gradient(seed) {
  const pixels = new Uint16Array(LOGO_PIXELS);
  for (let index = 0; index < LOGO_PIXELS; index++) pixels[index] = (index * 7 + seed * 131) & 0xffff;
  return pixels;
}

test('boot logo files round-trip through the firmware decoding rules', () => {
  const first = gradient(1);
  const second = first.slice();
  second.fill(0x07e0, 4000, 4300);
  second[9000] = 0x1234;
  const third = new Uint16Array(LOGO_PIXELS).fill(0xf800);
  const file = encodeBootLogo([
    { pixels: first, delay: 120 }, { pixels: second, delay: 5 }, { pixels: third, delay: 20000 },
  ], { plays: 3 });

  assert.equal(String.fromCharCode(...file.subarray(0, 4)), 'BPXL');
  const view = new DataView(file.buffer);
  assert.equal(view.getUint32(16, true), file.length - 32);
  assert.equal(view.getUint32(20, true), crc32(file.subarray(32)));

  const decoded = decodeBootLogo(file);
  assert.equal(decoded.plays, 3);
  assert.deepEqual(decoded.frames.map(frame => frame.delay), [120, 20, 10000]);
  assert.deepEqual(decoded.frames[0].pixels, first);
  assert.deepEqual(decoded.frames[1].pixels, second);
  assert.deepEqual(decoded.frames[2].pixels, third);
  // 第二幀只改了少數像素，沿用指令讓它遠小於完整畫面。
  assert.ok(encodeFrame(second, first).length < 700);
  assert.ok(encodeFrame(third, second).length < 10);
});

test('long literal and run spans split into the 8192-pixel instruction limit', () => {
  const noise = new Uint16Array(LOGO_PIXELS);
  let value = 1;
  for (let index = 0; index < LOGO_PIXELS; index++) {
    value = (value * 1103515245 + 12345) >>> 0;
    noise[index] = value >>> 16;
  }
  const flat = new Uint16Array(LOGO_PIXELS).fill(0xabcd);
  const decoded = decodeBootLogo(encodeBootLogo([{ pixels: noise, delay: 100 }, { pixels: flat, delay: 100 }]));
  assert.deepEqual(decoded.frames[0].pixels, noise);
  assert.deepEqual(decoded.frames[1].pixels, flat);
});

test('damaged or out-of-range boot logo files are rejected', () => {
  const file = encodeBootLogo([{ pixels: gradient(2), delay: 100 }]);
  const flipped = file.slice();
  flipped[40] ^= 1;
  assert.throws(() => decodeBootLogo(flipped), /無效/);
  assert.throws(() => decodeBootLogo(file.subarray(0, file.length - 1)), /無效/);
  assert.throws(() => encodeBootLogo([]), /1～300/);
  assert.throws(() => encodeBootLogo([{ pixels: gradient(1), delay: 100 }], { plays: 0 }), /播放次數/);
  assert.throws(() => encodeBootLogo([{ pixels: new Uint16Array(10), delay: 100 }]), /160 × 80/);
});

test('animation timelines merge frames, change speed and stay within eight seconds', () => {
  const delays = [100, 100, 100, 100, 100];
  const merged = buildTimeline(delays, { step: 2 });
  assert.deepEqual(merged.frames, [{ index: 0, delay: 200 }, { index: 2, delay: 200 }, { index: 4, delay: 100 }]);
  assert.equal(merged.duration, 500);
  assert.equal(merged.maxPlays, 16);

  const fast = buildTimeline(delays, { start: 1, end: 3, speed: 2, plays: 99 });
  assert.deepEqual(fast.frames.map(frame => [frame.index, frame.delay]), [[1, 50], [2, 50], [3, 50]]);
  assert.equal(fast.plays, 53);
  assert.equal(fast.truncated, false);

  const long = buildTimeline(Array(400).fill(20));
  assert.equal(long.frames.length, LOGO_MAX_FRAMES);
  assert.equal(long.truncated, true);

  const slow = buildTimeline([5000, 5000]);
  assert.deepEqual(slow.frames.map(frame => frame.delay), [5000, 3000]);
  assert.equal(slow.duration, LOGO_MAX_PLAY_MS);
  assert.equal(slow.truncated, true);
  assert.equal(slow.maxPlays, 1);
});

function frameOf(...colors) {
  const rgba = new Uint8ClampedArray(LOGO_PIXELS * 4);
  colors.forEach((color, index) => rgba.set([...color, 255], index * 4));
  return rgba;
}

test('color adjustments convert to the RGB565 panel format', () => {
  const pixels = adjustToRgb565(frameOf([255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 255, 255]));
  assert.equal(pixels.length, LOGO_PIXELS);
  assert.deepEqual([...pixels.subarray(0, 5)], [0xf800, 0x07e0, 0x001f, 0xffff, 0]);
  assert.equal(rgb565(255, 255, 255), 0xffff);
  assert.deepEqual([...rgb565ToRgba(pixels).subarray(0, 8)], [255, 0, 0, 255, 0, 255, 0, 255]);

  const [red, green, blue] = rgb565ToRgba(adjustToRgb565(frameOf([255, 0, 0]), { saturation: 0 }));
  assert.ok(Math.abs(red - green) <= 8 && Math.abs(green - blue) <= 8);
  assert.ok(rgb565ToRgba(adjustToRgb565(frameOf([200, 200, 200]), { brightness: -50 }))[0] < 200);
  const dithered = adjustToRgb565(frameOf(...Array(4).fill([100, 100, 100])), { dither: true });
  assert.ok(new Set(dithered.subarray(0, 4)).size > 1);
});

// 最小碼長 2：每兩個像素前送一次清除碼，讓碼長固定為 3 bits。
function lzw(indices) {
  const codes = [];
  for (let index = 0; index < indices.length; index += 2) codes.push(4, ...indices.slice(index, index + 2));
  codes.push(5);
  const out = [];
  let bits = 0;
  let count = 0;
  for (const code of codes) {
    bits |= code << count;
    count += 3;
    while (count >= 8) {
      out.push(bits & 255);
      bits >>= 8;
      count -= 8;
    }
  }
  if (count) out.push(bits & 255);
  return [2, out.length, ...out, 0];
}

function frameBlock({ delay, transparent = -1, disposal = 1, indices }) {
  const flags = disposal << 2 | (transparent >= 0 ? 1 : 0);
  return [
    0x21, 0xf9, 4, flags, delay & 255, delay >> 8, Math.max(0, transparent), 0,
    0x2c, 0, 0, 0, 0, 2, 0, 2, 0, 0, ...lzw(indices),
  ];
}

const tinyGif = Uint8Array.from([
  ...encoder.encode('GIF89a'), 2, 0, 2, 0, 0xf1, 0, 0,
  255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255,
  ...frameBlock({ delay: 5, indices: [0, 1, 2, 3] }),
  ...frameBlock({ delay: 2, transparent: 3, indices: [3, 3, 3, 0] }),
  0x3b,
]);

test('GIF frames are composed with transparency and their delays', () => {
  assert.equal(isGif(tinyGif), true);
  assert.equal(isGif(encoder.encode('\x89PNG')), false);
  assert.deepEqual(inspectGif(tinyGif), { width: 2, height: 2, frames: 2 });
  const frames = [];
  for (const frame of decodeGif(tinyGif)) frames.push({ delay: frame.delay, pixels: [...frame.pixels] });
  assert.deepEqual(frames, [
    { delay: 50, pixels: [255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255] },
    { delay: 20, pixels: [255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 0, 0, 255] },
  ]);
  assert.equal([...decodeGif(tinyGif, { maxFrames: 1 })].length, 1);
  assert.throws(() => [...decodeGif(tinyGif.subarray(0, 40))]);
});

// 依韌體 brd_boot_logo 的行為回覆開機畫面命令。
class FakeLogoFirmware {
  capacity = 0xb0000;
  stored = null;
  phase = 0;
  offset = 0;
  total = 0;
  dataPackets = 0;
  dropPacket = -1;
  commands = [];

  status(opcode, id, result = 0) {
    const reply = new Uint8Array(20);
    const view = new DataView(reply.buffer);
    reply.set([opcode | 0x40, id, result, this.phase]);
    view.setUint32(4, this.offset, true);
    view.setUint32(8, this.total, true);
    view.setUint32(12, this.capacity, true);
    view.setUint16(16, 240, true);
    reply[18] = 2 | 4 | 8 | 0x20 | (this.stored ? 0x10 : 0);
    reply[19] = 1;
    return reply;
  }

  handle(packet) {
    const opcode = packet[0] & ~0x40;
    const id = packet[1];
    const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
    assert.ok(packet[0] & 0x40);
    if (opcode !== 16) this.commands.push(opcode);
    switch (opcode) {
      case 1: return this.status(opcode, id);
      case 2:
        this.id = id;
        this.hash = Buffer.from(packet.subarray(2, 18)).toString('hex');
        return this.status(opcode, id);
      case 3:
        if (id !== this.id) return this.status(opcode, id, 5);
        this.total = view.getUint32(2, true);
        if (this.total > this.capacity) return this.status(opcode, id, 4);
        this.stored = null;
        this.buffer = new Uint8Array(this.total);
        this.phase = 1;
        this.offset = 0;
        return this.status(opcode, id);
      case 16: {
        if (this.dataPackets++ === this.dropPacket) return null;
        const offset = view.getUint32(2, true);
        if (this.phase === 1 && id === this.id && offset === this.offset) {
          this.buffer.set(packet.subarray(6), offset);
          this.offset += packet.length - 6;
        }
        return null;
      }
      case 6: return this.status(opcode, id);
      case 4: {
        const digest = createHash('md5').update(this.buffer).digest('hex');
        if (this.offset !== this.total || digest !== this.hash) {
          this.phase = 3;
          return this.status(opcode, id, 9);
        }
        this.phase = 2;
        this.stored = this.buffer;
        return this.status(opcode, id);
      }
      case 5: this.phase = 0; return this.status(opcode, id);
      case 7: this.stored = null; return this.status(opcode, id);
      default: return this.status(opcode, id, 11);
    }
  }
}

function fakeLink(firmware) {
  return {
    windowPackets: 4,
    maxData: 240,
    async exchange(packet) {
      const reply = firmware.handle(packet);
      return reply && new DataView(reply.buffer);
    },
    async send(packet) { firmware.handle(packet); },
  };
}

const sampleLogo = encodeBootLogo([
  { pixels: gradient(3), delay: 80 }, { pixels: gradient(4), delay: 80 },
]);

test('a boot logo upload resends lost packets and the device verifies it', async () => {
  const firmware = new FakeLogoFirmware();
  firmware.dropPacket = 5;
  const client = new BootLogoClient(fakeLink(firmware));
  const stages = [];
  const progress = [];
  const reply = await client.upload(sampleLogo, {
    onStage: stage => stages.push(stage),
    onProgress: written => progress.push(written),
  });
  assert.equal(reply.installed, true);
  assert.deepEqual(firmware.stored, sampleLogo);
  assert.deepEqual(stages, ['erasing', 'transferring', 'verifying']);
  assert.equal(progress.at(-1), sampleLogo.length);
  assert.ok(progress.every((value, index) => index === 0 || value > progress[index - 1]));

  const info = await client.info();
  assert.equal(info.installed, true);
  assert.equal(info.dedicated, true);
  await client.erase();
  assert.equal(firmware.stored, null);
  assert.equal((await client.info()).installed, false);
});

test('a boot logo upload stops before sending data the device cannot hold', async () => {
  const firmware = new FakeLogoFirmware();
  firmware.capacity = 1024;
  const client = new BootLogoClient(fakeLink(firmware));
  await assert.rejects(client.upload(sampleLogo), error => error instanceof BootLogoError && error.code === 4);
  assert.deepEqual(firmware.commands, [1]);
});

test('a canceled boot logo upload aborts the device session', async () => {
  const firmware = new FakeLogoFirmware();
  const abort = new AbortController();
  const client = new BootLogoClient(fakeLink(firmware));
  await assert.rejects(client.upload(sampleLogo, {
    signal: abort.signal,
    onProgress: () => abort.abort(),
  }), { name: 'AbortError' });
  assert.equal(firmware.commands.at(-1), 5);
  assert.equal(firmware.phase, 0);
});

test('firmware without boot logo support is reported as unsupported', async () => {
  const silent = { windowPackets: 4, maxData: 240, exchange: async () => null, send: async () => {} };
  assert.equal(await new BootLogoClient(silent).info(), null);
  const legacy = { ...silent, exchange: async packet => new DataView(new FakeLogoFirmware().status(packet[0] & ~0x40, packet[1], 11).buffer) };
  assert.equal(await new BootLogoClient(legacy).info(), null);
});

class FakeUsbLogoPort {
  firmware = new FakeLogoFirmware();
  lines = 0;

  async open() {
    this.readable = new ReadableStream({ start: controller => { this.controller = controller; } });
    this.writable = new WritableStream({ write: bytes => this.request(decoder.decode(bytes)) });
  }

  async close() {}

  request(line) {
    const settings = /^\nBPX1>([0-9a-f]{16})\n$/.exec(line);
    if (settings) {
      const [, , command, sequence] = Buffer.from(settings[1], 'hex');
      const reply = new Uint8Array(20);
      reply.set([0xc2, 1, command, sequence]);
      if (command === 0x30) reply.set(encoder.encode('V1.1.0'), 6);
      this.controller.enqueue(encoder.encode(`BPX1<${Buffer.from(reply).toString('hex')}\n`));
      return;
    }
    const transfer = /^\nBPXO>([0-9a-f]+)\n$/.exec(line);
    assert.ok(transfer, `unexpected USB line ${JSON.stringify(line)}`);
    const bytes = Buffer.from(transfer[1], 'hex');
    const packet = bytes.subarray(0, -4);
    assert.ok(packet.length <= 246);
    assert.equal(bytes.readUInt32LE(bytes.length - 4), crc32(packet));
    this.lines++;
    const reply = this.firmware.handle(new Uint8Array(packet));
    if (!reply) return;
    // 回覆可能夾在韌體日誌之間，並被切成兩段送出。
    const frame = `I (90) boot_logo: busy\r\n\nBPXO<${Buffer.from(reply).toString('hex')}\n`;
    this.controller.enqueue(encoder.encode(frame.slice(0, 30)));
    this.controller.enqueue(encoder.encode(frame.slice(30)));
  }
}

test('USB carries the boot logo upload as checked hex lines beside the settings channel', async () => {
  const port = new FakeUsbLogoPort();
  const session = await connectUsbConfiguration(port, { probeTimeout: 50 });
  try {
    assert.equal(session.version, 'V1.1.0');
    assert.equal(session.transfer.maxData, 240);
    const client = new BootLogoClient(session.transfer);
    await client.upload(sampleLogo);
    assert.deepEqual(port.firmware.stored, sampleLogo);
    assert.ok(port.lines > Math.ceil(sampleLogo.length / 240));
  } finally {
    await session.disconnect();
  }
});
