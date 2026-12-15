import assert from 'node:assert/strict';
import { test } from 'node:test';

import { PALETTE_COLORS } from '../palette.mjs';
import * as editor from '../palette-editor.mjs';
import { TFT_PREVIEW_FRAMES } from '../tft-preview-frames.mjs';

const stock = () => Uint16Array.from(PALETTE_COLORS, color => color.defaultValue);

test('TFT scene order matches the device scene codes', () => {
  assert.deepEqual(TFT_PREVIEW_FRAMES.map(({ id }) => id), [
    'live', 'wait', 'curve', 'history', 'menu', 'sensor', 'calibration',
    'warning', 'shutdown', 'boot', 'ota', 'connection',
  ]);
});

test('a linked edit updates every role with the same factory RGB565', () => {
  assert.equal(typeof editor.createPaletteDraft, 'function');
  const palette = editor.createPaletteDraft();
  palette.edit(2, 42, 0x07e0);

  const expected = PALETTE_COLORS.filter(({ defaultValue }) => defaultValue === 0xfe8b)
    .map(({ id }) => [id, 0x07e0]);
  assert.deepEqual(palette.changes(), expected);
  assert.deepEqual(palette.sceneChanges(), []);
  assert.equal(palette.value(3, 48), 0x07e0);
  assert.equal(palette.value(2, 43), 0xfbe9);
});

test('unlinking snapshots the current color for the selected role and scene', () => {
  const palette = editor.createPaletteDraft();
  palette.edit(0, 14, 0x001f);
  palette.toggleLink(1, 14);
  assert.deepEqual(palette.sceneChanges(), [{ scene: 1, role: 14, value: 0x001f }]);

  palette.edit(1, 14, 0x07e0);
  palette.edit(4, 0, 0xf800);
  assert.equal(palette.value(1, 14), 0x07e0);
  assert.equal(palette.value(0, 14), 0xf800);
  assert.equal(palette.value(4, 0), 0xf800);
  assert.deepEqual(palette.sceneChanges(), [{ scene: 1, role: 14, value: 0x07e0 }]);
});

test('relinking a saved override reapplies the shared color and queues removal', () => {
  const palette = editor.createPaletteDraft();
  const colors = stock();
  colors[42] = 0xf800;
  palette.load(colors, [{ scene: 2, role: 42, value: 0 }]);
  assert.equal(palette.value(2, 42), 0);
  assert.deepEqual(palette.changes(), []);

  palette.toggleLink(2, 42);
  assert.equal(palette.value(2, 42), 0xf800);
  assert.equal(palette.value(3, 48), 0xfe8b);
  assert.deepEqual(palette.sceneChanges(), [{ scene: 2, role: 42, value: null }]);
});

test('a palette file replaces the draft while preserving the device baseline', () => {
  const shared = editor.createPaletteDraft();
  shared.edit(2, 42, 0x07e0);
  shared.toggleLink(3, 48);
  shared.edit(3, 48, 0x001f);

  const receiving = editor.createPaletteDraft();
  receiving.load(stock(), [{ scene: 2, role: 42, value: 0xf800 }]);
  receiving.importFile(shared.exportFile());
  assert.deepEqual(receiving.changes(), shared.changes());
  assert.deepEqual(receiving.sceneChanges(), [
    { scene: 2, role: 42, value: null }, { scene: 3, role: 48, value: 0x001f },
  ]);
  assert.equal(receiving.value(2, 42), 0x07e0);
  assert.equal(receiving.value(3, 48), 0x001f);
});

test('invalid files leave the existing palette draft intact', () => {
  const palette = editor.createPaletteDraft();
  palette.edit(2, 42, 0x07e0);
  const before = palette.exportFile();
  const file = JSON.parse(before);
  const override = { scene: 2, role: 42, value: 0x001f };
  for (const invalid of [
    '{',
    JSON.stringify({ ...file, version: file.version + 1 }),
    JSON.stringify({ ...file, colors: file.colors.slice(1) }),
    JSON.stringify({ ...file, colors: [65536, ...file.colors.slice(1)] }),
    JSON.stringify({ ...file, overrides: [override, override] }),
    JSON.stringify({ ...file, overrides: [{ ...override, scene: 12 }] }),
    JSON.stringify({ ...file, overrides: [{ ...override, value: null }] }),
  ]) {
    assert.throws(() => palette.importFile(invalid));
    assert.equal(palette.exportFile(), before);
  }
});

test('legacy devices accept base palettes and reject per-scene overrides', () => {
  const palette = editor.createPaletteDraft();
  palette.load(stock(), null);
  palette.toggleLink(2, 42);
  assert.deepEqual(palette.sceneChanges(), []);

  const shared = editor.createPaletteDraft();
  shared.edit(2, 42, 0x07e0);
  palette.importFile(shared.exportFile());
  assert.equal(palette.value(2, 42), 0x07e0);
  const before = palette.exportFile();

  shared.toggleLink(2, 42);
  assert.throws(() => palette.importFile(shared.exportFile()));
  assert.equal(palette.exportFile(), before);
});
