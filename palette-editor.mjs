import { PALETTE_COLORS } from './palette.mjs';

import { TFT_PREVIEW_FRAMES } from './tft-preview-frames.mjs';

const defaults = () => Uint16Array.from(PALETTE_COLORS, ({ defaultValue }) => defaultValue);

function rgb565ToHex(color) {
  const components = [(color >> 11) * 255 / 31, ((color >> 5) & 63) * 255 / 63, (color & 31) * 255 / 31];
  return '#' + components.map(component => Math.round(component).toString(16).padStart(2, '0')).join('');
}

function parseColor(input) {
  const code = input.trim();
  if (/^0x[0-9a-f]{4}$/i.test(code)) return Number.parseInt(code.slice(2), 16);
  if (!/^#?[0-9a-f]{6}$/i.test(code)) return null;
  const rgb = Number.parseInt(code.replace('#', ''), 16);
  return ((rgb >> 8) & 0xf800) | ((rgb >> 5) & 0x07e0) | ((rgb >> 3) & 0x001f);
}

const previewRuns = new Map(TFT_PREVIEW_FRAMES.map(({ id, runs }) =>
  [id, Uint8Array.from(atob(runs), byte => byte.charCodeAt(0))]));

function drawPreview(canvas, colors, mode) {
  const context = canvas.getContext('2d');
  const frame = context.createImageData(canvas.width, canvas.height);
  const runs = previewRuns.get(mode);
  let offset = 0;
  for (let index = 0; index < runs.length;) {
    const length = runs[index++];
    const role = runs[index++];
    const color = role === 255 ? runs[index++] | (runs[index++] << 8) : colors[role];
    const r = Math.floor((color >> 11) * 255 / 31);
    const g = Math.floor(((color >> 5) & 63) * 255 / 63);
    const b = Math.floor((color & 31) * 255 / 31);
    for (let count = 0; count < length; ++count) {
      frame.data[offset++] = r;
      frame.data[offset++] = g;
      frame.data[offset++] = b;
      frame.data[offset++] = 255;
    }
  }
  context.putImageData(frame, 0, 0);
}

export function createPaletteEditor(canvas, container, onChange) {
  let original = defaults();
  let draft = original.slice();
  let mode = 'menu';
  const fields = new Map();
  const groups = new Map();

  function sync(id) {
    const { swatch, hex } = fields.get(id);
    const color = rgb565ToHex(draft[id]);
    swatch.value = color;
    hex.value = color.toUpperCase();
    hex.setCustomValidity('');
  }

  const preview = () => drawPreview(canvas, draft, mode);
  function change(id, value) {
    draft[id] = value;
    preview();
    onChange();
  }

  for (const { id, label, group } of PALETTE_COLORS) {
    if (!groups.has(group)) {
      const section = document.createElement('details');
      section.className = 'color-group';
      section.open = groups.size === 0;
      const summary = document.createElement('summary');
      summary.textContent = group;
      const content = document.createElement('div');
      content.className = 'color-group-fields';
      section.append(summary, content);
      container.append(section);
      groups.set(group, { section, content });
    }
    const row = document.createElement('div');
    row.className = 'color-row';
    const name = document.createElement('label');
    name.className = 'color-name';
    name.textContent = label;
    name.htmlFor = `color-swatch-${id}`;
    const swatch = document.createElement('input');
    swatch.id = name.htmlFor;
    swatch.className = 'color-swatch';
    swatch.type = 'color';
    const hex = document.createElement('input');
    hex.className = 'color-value';
    hex.type = 'text';
    hex.setAttribute('aria-label', `${label}色碼`);
    hex.autocomplete = 'off';
    hex.spellcheck = false;
    hex.maxLength = 7;
    fields.set(id, { row, swatch, hex });
    sync(id);
    swatch.addEventListener('input', () => {
      const value = parseColor(swatch.value);
      hex.value = rgb565ToHex(value).toUpperCase();
      hex.setCustomValidity('');
      change(id, value);
    });
    hex.addEventListener('input', () => {
      const value = parseColor(hex.value);
      hex.setCustomValidity(value === null ? '請輸入 #RRGGBB 或 0xF800 格式的色碼。' : '');
      if (value === null) { onChange(); return; }
      swatch.value = rgb565ToHex(value);
      change(id, value);
    });
    hex.addEventListener('blur', () => {
      if (hex.validity.valid) sync(id);
    });
    row.append(name, swatch, hex);
    groups.get(group).content.append(row);
  }

  const changes = () => PALETTE_COLORS
    .filter(({ id }) => original[id] !== draft[id])
    .map(({ id }) => [id, draft[id]]);
  const updateAll = () => { for (const id of fields.keys()) sync(id); preview(); };
  preview();
  return {
    setMode(next) { mode = next; preview(); },
    load(colors = defaults()) {
      original = colors.slice();
      draft = colors.slice();
      updateAll();
    },
    reset() { draft = defaults(); updateAll(); },
    changes,
    filter(text) {
      const query = text.trim().toLowerCase();
      const matches = new Set();
      for (const { id, key, label, group } of PALETTE_COLORS) {
        const visible = !query || [key, label, group].some(value => value.toLowerCase().includes(query));
        fields.get(id).row.hidden = !visible;
        if (visible) matches.add(group);
      }
      const firstGroup = groups.keys().next().value;
      for (const [group, { section }] of groups) {
        section.hidden = !matches.has(group);
        section.open = query ? !section.hidden : group === firstGroup;
      }
      return matches.size > 0;
    },
    setBusy(busy) {
      for (const { swatch, hex } of fields.values()) swatch.disabled = hex.disabled = busy;
    },
    valid() { return Array.from(fields.values()).every(({ hex }) => hex.validity.valid); },
  };
}
