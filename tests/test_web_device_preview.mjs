import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  BootLogoClient, decodeBootLogo, encodeBootLogo, fitBootLogo, LOGO_PIXELS,
} from '../boot-logo.mjs';
import { LogoPreview } from '../logo-preview.mjs';
import { PALETTE_COLORS } from '../palette.mjs';
import { createPaletteDraft, diffPaletteStates } from '../palette-editor.mjs';
import { PalettePreview } from '../palette-preview.mjs';
import { SettingsClient } from '../settings.mjs';

const stock = () => Uint16Array.from(PALETTE_COLORS, color => color.defaultValue);
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

test('palette states diff into the stage and clear requests between two drafts', () => {
  const palette = createPaletteDraft();
  palette.load(stock(), [{ scene: 2, role: 42, value: 0xf800 }]);
  const baseline = palette.baseline();
  palette.edit(0, 1, 0x1234);
  palette.toggleLink(2, 42);
  palette.toggleLink(5, 3);
  const edited = palette.snapshot();
  const { changes, sceneChanges } = diffPaletteStates(baseline, edited);
  assert.deepEqual(changes, palette.changes());
  assert.deepEqual(sceneChanges, palette.sceneChanges());

  // 回到原本的顏色時要把裝置草稿改回去，不能只送新的差異。
  palette.edit(0, 1, baseline.colors[1]);
  palette.toggleLink(2, 42);
  palette.edit(2, 42, 0xf800);
  const back = diffPaletteStates(edited, palette.snapshot());
  assert.ok(back.changes.every(([id, value]) => value === baseline.colors[id]));
  assert.ok(back.changes.some(([id]) => id === 1));
  assert.deepEqual(back.sceneChanges, [{ scene: 2, role: 42, value: 0xf800 }]);
});

function fakeSettingsDevice() {
  const sent = [];
  const replies = new Map();
  return {
    sent,
    replies,
    client: new SettingsClient(async packet => {
      sent.push([packet[2], packet[4], packet[5] | packet[6] << 8, packet[7]]);
      const reply = new Uint8Array(20);
      reply.set([0xc2, 1, packet[2], packet[3], replies.get(packet[2]) ?? (packet[2] === 0x12 ? 2 : 0), packet[4]]);
      // 讓並行的命令有機會插隊；SettingsClient 必須依序送出。
      await wait(1);
      return new DataView(reply.buffer);
    }),
  };
}

test('a palette preview stages only changed colors and saves without discarding the draft', async () => {
  const device = fakeSettingsDevice();
  const palette = createPaletteDraft();
  palette.load(stock(), []);
  palette.edit(0, 1, 0x1111);
  const preview = new PalettePreview(device.client, { heartbeatMs: 5 });
  await preview.start(palette.baseline(), palette.snapshot());
  assert.equal(preview.active, true);
  const linked = palette.changes().length;
  assert.deepEqual(device.sent[0], [0x13, 0, 0, 0]);
  assert.equal(device.sent.filter(([command]) => command === 0x11).length, linked);
  assert.deepEqual(device.sent.at(-1), [0x18, 1, 0, 0]);

  device.sent.length = 0;
  palette.toggleLink(3, 1);
  palette.edit(3, 1, 0x2222);
  const first = preview.update(palette.snapshot());
  palette.edit(3, 1, 0x3333);
  const second = preview.update(palette.snapshot());
  await Promise.all([first, second]);
  assert.deepEqual(device.sent.filter(([command]) => command !== 0x18), [[0x16, 1, 0x3333, 3]]);

  await wait(20);
  assert.ok(device.sent.some(([command, parameter]) => command === 0x18 && parameter === 1));

  device.sent.length = 0;
  palette.edit(0, 1, 0x4444);
  await preview.save(palette.snapshot());
  assert.equal(preview.active, false);
  const commands = device.sent.map(([command]) => command);
  assert.ok(!commands.includes(0x13));
  assert.equal(commands.at(-1), 0x12);
  await wait(20);
  assert.equal(device.sent.at(-1)[0], 0x12);
});

test('stopping or losing a palette preview discards the device draft', async () => {
  const device = fakeSettingsDevice();
  const palette = createPaletteDraft();
  palette.load(stock(), []);
  const lost = [];
  const preview = new PalettePreview(device.client, { heartbeatMs: 5, onLost: error => lost.push(error) });
  await preview.start(palette.baseline(), palette.snapshot());
  await preview.stop();
  assert.equal(preview.active, false);
  assert.equal(device.sent.at(-1)[0], 0x13);

  await preview.start(palette.baseline(), palette.snapshot());
  device.replies.set(0x18, 8);
  await wait(30);
  assert.equal(preview.active, false);
  assert.match(lost[0].message, /忙碌/);
  assert.equal(device.sent.at(-1)[0], 0x13);

  // 舊版韌體不認得預覽命令：開始預覽失敗，並捨棄剛暫存的草稿。
  device.replies.set(0x18, 5);
  await assert.rejects(preview.start(palette.baseline(), palette.snapshot()), /V1\.2\.0/);
  assert.equal(preview.active, false);
  assert.equal(device.sent.at(-1)[0], 0x13);
});

function frames(count) {
  return Array.from({ length: count }, (_, index) => {
    const pixels = new Uint16Array(LOGO_PIXELS);
    for (let pixel = 0; pixel < LOGO_PIXELS; pixel++) pixels[pixel] = (pixel * 13 + index * 977) & 0xffff;
    return { pixels, delay: 100 };
  });
}

test('a boot logo that does not fit the preview memory keeps its leading frames', () => {
  const file = encodeBootLogo(frames(4), { plays: 2 });
  assert.deepEqual(fitBootLogo(file, file.length), { file, frames: 4, truncated: false });
  const fitted = fitBootLogo(file, file.length - 1);
  assert.equal(fitted.truncated, true);
  assert.equal(fitted.frames, 3);
  const decoded = decodeBootLogo(fitted.file);
  assert.equal(decoded.frames.length, 3);
  assert.equal(decoded.plays, 2);
  assert.deepEqual(decoded.frames[2].pixels, decodeBootLogo(file).frames[2].pixels);
  assert.equal(fitBootLogo(file, 100), null);
});

// 只模擬預覽通道：RAM 暫存、COMMIT 寫入 Flash、STOP 結束預覽。
class FakePreviewFirmware {
  capacity = 128 * 1024;
  previewing = false;
  buffer = null;
  shown = null;
  stored = null;
  commands = [];
  // 接下來幾次 HASH 回覆 BUSY，模擬裝置暫時忙碌。
  busyHashes = 0;

  status(code, id, result = 0) {
    const reply = new Uint8Array(20);
    const view = new DataView(reply.buffer);
    reply.set([code, id, result, this.phase ?? 0]);
    view.setUint32(4, this.offset ?? 0, true);
    view.setUint32(8, this.buffer?.length ?? 0, true);
    view.setUint32(12, this.capacity, true);
    view.setUint16(16, 240, true);
    reply[18] = 2 | 4 | 8 | 0x20 | (this.stored ? 0x10 : 0) | (this.previewing ? 0x40 : 0);
    reply[19] = 1;
    return reply;
  }

  handle(packet) {
    assert.equal(packet[0] & 0x60, 0x60);
    const opcode = packet[0] & 0x1f;
    const id = packet[1];
    const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
    if (opcode !== 16) this.commands.push(opcode);
    switch (opcode) {
      case 1: return this.status(packet[0], id);
      case 2:
        if (this.busyHashes > 0) {
          this.busyHashes--;
          return this.status(packet[0], id, 2);
        }
        this.previewing = true;
        return this.status(packet[0], id);
      case 3:
        this.buffer = new Uint8Array(view.getUint32(2, true));
        if (this.buffer.length > this.capacity) return this.status(packet[0], id, 4);
        this.offset = 0;
        this.phase = 1;
        return this.status(packet[0], id);
      case 16:
        this.buffer.set(packet.subarray(6), view.getUint32(2, true));
        this.offset = view.getUint32(2, true) + packet.length - 6;
        return null;
      case 6: return this.status(packet[0], id);
      case 4: this.phase = 2; this.shown = this.buffer; return this.status(packet[0], id);
      case 7: this.previewing = false; this.shown = null; return this.status(packet[0], id);
      case 8:
        this.stored = this.shown;
        this.previewing = false;
        return this.status(packet[0], id);
      default: return this.status(packet[0], id, 11);
    }
  }
}

function previewLink(firmware) {
  return {
    windowPackets: 4,
    maxData: 240,
    async exchange(packet) {
      await null;
      const reply = firmware.handle(packet);
      return reply && new DataView(reply.buffer);
    },
    async send(packet) { firmware.handle(packet); },
  };
}

test('a boot logo preview plays from device memory and commits the same file', async () => {
  const firmware = new FakePreviewFirmware();
  const client = new BootLogoClient(previewLink(firmware));
  const updates = [];
  const preview = new LogoPreview(client, { heartbeatMs: 5, onUpdate: shown => updates.push(shown) });
  const first = encodeBootLogo(frames(1));
  await preview.start(first);
  assert.deepEqual(firmware.shown, first);
  assert.equal(updates.at(-1).truncated, false);

  // 快速連續調整只傳送最後的檔案。
  const second = encodeBootLogo(frames(2));
  const third = encodeBootLogo(frames(3));
  await Promise.all([preview.update(second), preview.update(third)]);
  assert.deepEqual(firmware.shown, third);
  assert.ok(!updates.some(shown => shown.source === second));

  await wait(20);
  assert.ok(firmware.commands.filter(code => code === 1).length > 3);
  assert.equal(await preview.save(third), true);
  assert.deepEqual(firmware.stored, third);
  assert.equal(preview.active, false);
  assert.equal(firmware.commands.at(-1), 8);
});

test('a truncated boot logo preview is not committed and the device ends the preview', async () => {
  const firmware = new FakePreviewFirmware();
  const file = encodeBootLogo(frames(4));
  firmware.capacity = file.length - 1;
  const lost = [];
  const preview = new LogoPreview(new BootLogoClient(previewLink(firmware)), {
    heartbeatMs: 5, onLost: error => lost.push(error),
  });
  await preview.start(file);
  assert.equal(preview.shown.truncated, true);
  assert.equal(decodeBootLogo(firmware.shown).frames.length, 3);
  assert.equal(await preview.save(file), false);
  assert.equal(firmware.commands.at(-1), 7);
  assert.equal(firmware.stored, null);

  // 裝置自行結束預覽（例如逾時）時，網頁重新傳送目前的畫面，預覽持續到使用者結束。
  await preview.start(file);
  firmware.previewing = false;
  firmware.shown = null;
  await wait(30);
  assert.equal(preview.active, true);
  assert.equal(firmware.previewing, true);
  assert.equal(decodeBootLogo(firmware.shown).frames.length, 3);
  assert.deepEqual(lost, []);
  await preview.stop();
});

test('a boot logo preview keeps following edits through occasional failures', async () => {
  const firmware = new FakePreviewFirmware();
  const retries = [];
  const lost = [];
  const preview = new LogoPreview(new BootLogoClient(previewLink(firmware)), {
    heartbeatMs: 1000, retryMs: 5, onRetry: error => retries.push(error), onLost: error => lost.push(error),
  });
  await preview.start(encodeBootLogo(frames(1)));

  // 一次失敗後自動重送，不必再按一次預覽。
  firmware.busyHashes = 1;
  const second = encodeBootLogo(frames(2));
  await preview.update(second);
  assert.equal(retries.length, 1);
  assert.equal(preview.active, true);
  await wait(30);
  assert.deepEqual(firmware.shown, second);
  assert.equal(preview.shown.source, second);

  // 連續失敗才結束預覽。
  firmware.busyHashes = 10;
  await preview.update(encodeBootLogo(frames(3)));
  await wait(50);
  assert.equal(preview.active, false);
  assert.equal(lost.length, 1);
  assert.equal(firmware.previewing, false);
});

test('edits made while the first preview file is sent follow right after it', async () => {
  const firmware = new FakePreviewFirmware();
  const preview = new LogoPreview(new BootLogoClient(previewLink(firmware)), { heartbeatMs: 1000 });
  const first = encodeBootLogo(frames(1));
  const edited = encodeBootLogo(frames(2));
  const starting = preview.start(first);
  assert.equal(preview.active, true);
  await preview.update(edited);
  await starting;
  await wait(20);
  assert.deepEqual(firmware.shown, edited);
  assert.equal(preview.shown.source, edited);
  await preview.stop();
});

test('stopping while the first preview file is sent ends the preview on the device', async () => {
  const firmware = new FakePreviewFirmware();
  const preview = new LogoPreview(new BootLogoClient(previewLink(firmware)), { heartbeatMs: 5 });
  const starting = preview.start(encodeBootLogo(frames(1)));
  await preview.stop();
  await starting;
  assert.equal(preview.active, false);
  assert.equal(firmware.previewing, false);
  assert.equal(firmware.commands.at(-1), 7);
  await wait(20);
  assert.equal(firmware.commands.at(-1), 7);
});

test('firmware without the preview channel is reported as unsupported', async () => {
  const legacy = {
    windowPackets: 4, maxData: 240, send: async () => {},
    async exchange(packet) {
      const reply = new Uint8Array(20);
      reply.set([packet[0], packet[1], 11, 0]);
      reply[19] = 1;
      return new DataView(reply.buffer);
    },
  };
  const client = new BootLogoClient(legacy);
  assert.equal(await client.previewInfo(), null);
  await assert.rejects(new LogoPreview(client).start(encodeBootLogo(frames(1))), /V1\.2\.0/);
});
