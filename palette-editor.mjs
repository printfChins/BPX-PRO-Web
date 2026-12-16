import { PALETTE_COLORS, PALETTE_SCHEMA } from './palette.mjs';
import { TFT_PREVIEW_FRAMES } from './tft-preview-frames.mjs';

const width = 160;
const height = 80;
const literalRole = 255;
const roleCount = PALETTE_COLORS.length;
const fileFormat = 'bpx-pro-palette';
const fileVersion = 1;

const defaults = () => Uint16Array.from(PALETTE_COLORS, ({ defaultValue }) => defaultValue);
const factoryColor = role => PALETTE_COLORS[role].defaultValue;
const overrideKey = (scene, role) => scene * roleCount + role;
const overrideEntry = (key, value) => ({ scene: Math.floor(key / roleCount), role: key % roleCount, value });

const colorGroups = new Map();
for (const { id, defaultValue } of PALETTE_COLORS) {
  if (!colorGroups.has(defaultValue)) colorGroups.set(defaultValue, []);
  colorGroups.get(defaultValue).push(id);
}

const validColor = value => Number.isInteger(value) && value >= 0 && value <= 0xffff;

function readPaletteFile(text) {
  let file;
  try {
    file = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('配色檔不是有效的 JSON。');
  }
  if (file?.format !== fileFormat || file.version !== fileVersion || file.paletteSchema !== PALETTE_SCHEMA) {
    throw new Error('不支援此配色檔的格式或版本。');
  }
  if (!Array.isArray(file.colors) || file.colors.length !== roleCount || !file.colors.every(validColor)) {
    throw new Error('配色檔的色票數量或色值不正確。');
  }
  if (!Array.isArray(file.overrides)) throw new Error('配色檔缺少個別畫面的色票資料。');

  const overrides = new Map();
  for (const entry of file.overrides) {
    const { scene, role, value } = entry ?? {};
    if (!Number.isInteger(scene) || scene < 0 || scene >= TFT_PREVIEW_FRAMES.length ||
        !Number.isInteger(role) || role < 0 || role >= roleCount || !validColor(value)) {
      throw new Error('配色檔包含無效的畫面、部位或色值。');
    }
    const key = overrideKey(scene, role);
    if (overrides.has(key)) throw new Error('配色檔包含重複的畫面與部位。');
    overrides.set(key, value);
  }
  return { colors: Uint16Array.from(file.colors), overrides };
}

// 從裝置目前的草稿 from 變成 to 所需的暫存命令；to 沒有的畫面色票以 null 表示清除。
export function diffPaletteStates(from, to) {
  const changes = PALETTE_COLORS.filter(({ id }) => from.colors[id] !== to.colors[id]).map(({ id }) => [id, to.colors[id]]);
  const keys = new Set([...from.overrides.keys(), ...to.overrides.keys()]);
  const sceneChanges = [...keys].sort((a, b) => a - b)
    .filter(key => from.overrides.get(key) !== to.overrides.get(key))
    .map(key => overrideEntry(key, to.overrides.get(key) ?? null));
  return { changes, sceneChanges };
}

export function createPaletteDraft() {
  let original = defaults();
  let draft = original.slice();
  let originalOverrides = new Map();
  let draftOverrides = new Map();

  return {
    load(colors = defaults(), overrides = []) {
      original = colors.slice();
      draft = original.slice();
      originalOverrides = overrides === null ? null : new Map(overrides.map(({ scene, role, value }) =>
        [overrideKey(scene, role), value]));
      draftOverrides = new Map(originalOverrides);
    },
    reset() {
      draft = defaults();
      draftOverrides.clear();
    },
    changes() {
      return PALETTE_COLORS.filter(({ id }) => original[id] !== draft[id]).map(({ id }) => [id, draft[id]]);
    },
    sceneChanges() {
      if (!originalOverrides) return [];
      const keys = new Set([...originalOverrides.keys(), ...draftOverrides.keys()]);
      return [...keys].sort((a, b) => a - b)
        .filter(key => originalOverrides.get(key) !== draftOverrides.get(key))
        .map(key => overrideEntry(key, draftOverrides.get(key) ?? null));
    },
    supportsOverrides() { return originalOverrides !== null; },
    // 完整的配色狀態，供裝置預覽比對差異。baseline 是裝置上已儲存的配色。
    snapshot() { return { colors: draft.slice(), overrides: new Map(draftOverrides) }; },
    baseline() { return { colors: original.slice(), overrides: new Map(originalOverrides ?? []) }; },
    isLinked(scene, role) { return !draftOverrides.has(overrideKey(scene, role)); },
    value(scene, role) { return draftOverrides.get(overrideKey(scene, role)) ?? draft[role]; },
    edit(scene, role, value) {
      const key = overrideKey(scene, role);
      if (draftOverrides.has(key)) {
        draftOverrides.set(key, value);
        return;
      }
      for (const linkedRole of colorGroups.get(factoryColor(role))) draft[linkedRole] = value;
    },
    toggleLink(scene, role) {
      if (!originalOverrides) return;
      const key = overrideKey(scene, role);
      if (!draftOverrides.delete(key)) draftOverrides.set(key, draft[role]);
    },
    exportFile() {
      return JSON.stringify({
        format: fileFormat,
        version: fileVersion,
        paletteSchema: PALETTE_SCHEMA,
        colors: Array.from(draft),
        overrides: [...draftOverrides.keys()].sort((a, b) => a - b)
          .map(key => overrideEntry(key, draftOverrides.get(key))),
      }, null, 2) + '\n';
    },
    importFile(text) {
      const { colors, overrides } = readPaletteFile(text);
      if (!originalOverrides && overrides.size) throw new Error('目前的裝置韌體不支援個別畫面的配色。');
      draft = colors;
      draftOverrides = overrides;
    },
  };
}

const expand5 = Array.from({ length: 32 }, (_, value) => Math.round(value * 255 / 31));
const expand6 = Array.from({ length: 64 }, (_, value) => Math.round(value * 255 / 63));

function rgb565ToHex(color) {
  const components = [expand5[color >> 11], expand6[(color >> 5) & 63], expand5[color & 31]];
  return '#' + components.map(component => component.toString(16).padStart(2, '0')).join('');
}

function parseColor(input) {
  const code = input.trim();
  if (/^0x[0-9a-f]{4}$/i.test(code)) return Number.parseInt(code.slice(2), 16);
  if (!/^#?[0-9a-f]{6}$/i.test(code)) return null;
  const rgb = Number.parseInt(code.replace('#', ''), 16);
  return ((rgb >> 8) & 0xf800) | ((rgb >> 5) & 0x07e0) | ((rgb >> 3) & 0x001f);
}

const previewFrames = TFT_PREVIEW_FRAMES.map(({ id, label, runs }, scene) => {
  const bytes = Uint8Array.from(atob(runs), byte => byte.charCodeAt(0));
  const pixels = new Uint8Array(width * height);
  const literals = new Uint16Array(pixels.length);
  const used = new Set();
  let offset = 0;
  for (let index = 0; index < bytes.length;) {
    const length = bytes[index++];
    const role = bytes[index++];
    pixels.fill(role, offset, offset + length);
    if (role === literalRole) {
      const color = bytes[index++] | (bytes[index++] << 8);
      literals.fill(color, offset, offset + length);
    } else {
      used.add(role);
    }
    offset += length;
  }
  return { id, label, scene, pixels, literals, roles: [...used].sort((a, b) => a - b) };
});

function drawPreview(canvas, frame, palette) {
  const context = canvas.getContext('2d');
  const image = context.createImageData(width, height);
  const colors = new Uint16Array(roleCount);
  for (const role of frame.roles) colors[role] = palette.value(frame.scene, role);
  for (let pixel = 0; pixel < frame.pixels.length; pixel++) {
    const role = frame.pixels[pixel];
    const color = role === literalRole ? frame.literals[pixel] : colors[role];
    const offset = pixel * 4;
    image.data[offset] = expand5[color >> 11];
    image.data[offset + 1] = expand6[(color >> 5) & 63];
    image.data[offset + 2] = expand5[color & 31];
    image.data[offset + 3] = 255;
  }
  context.putImageData(image, 0, 0);
}

function nearestPixel(frame, role) {
  let bestPixel = -1;
  let bestDistance = Infinity;
  for (let pixel = 0; pixel < frame.pixels.length; pixel++) {
    if (frame.pixels[pixel] !== role) continue;
    const distance = (pixel % width - width / 2) ** 2 + (Math.floor(pixel / width) - height / 2) ** 2;
    if (distance < bestDistance) {
      bestPixel = pixel;
      bestDistance = distance;
    }
  }
  return bestPixel;
}

export function createPaletteEditor(canvas, container, onChange) {
  const preview = canvas.closest('.preview-card');
  const marker = preview.querySelector('.preview-pixel');
  const roleName = preview.querySelector('.active-color-name');
  const scope = preview.querySelector('.color-link-scope');
  const swatch = preview.querySelector('#palette-color');
  const hex = preview.querySelector('#palette-hex');
  const related = preview.querySelector('.related-previews');
  const sceneName = container.closest('form').querySelector('.palette-scene-name');
  const palette = createPaletteDraft();
  const rows = new Map();
  const relatedFrames = [...new Set(['history', 'sensor', 'menu', ...previewFrames.map(({ id }) => id)])]
    .map(id => previewFrames.find(frame => frame.id === id));
  let frame = previewFrames[0];
  let role = frame.roles[0];
  let pixel = nearestPixel(frame, role);
  let miniatures = [];
  let busy = false;

  function syncControls() {
    swatch.disabled = hex.disabled = busy;
    for (const { link } of rows.values()) link.disabled = busy || !palette.supportsOverrides();
  }

  function syncHex() {
    hex.value = rgb565ToHex(palette.value(frame.scene, role)).toUpperCase();
    hex.setCustomValidity('');
    hex.removeAttribute('aria-invalid');
  }

  function refresh() {
    drawPreview(canvas, frame, palette);
    for (const { canvas: surface, frame: other } of miniatures) drawPreview(surface, other, palette);

    marker.style.left = `${(pixel % width + 0.5) / width * 100}%`;
    marker.style.top = `${(Math.floor(pixel / width) + 0.5) / height * 100}%`;
    swatch.value = rgb565ToHex(palette.value(frame.scene, role));
    roleName.textContent = PALETTE_COLORS[role].label;
    const linkScope = !palette.supportsOverrides() ? '此韌體支援共用色號。更新後可調整個別畫面。' :
      palette.isLinked(frame.scene, role) ? '連動各畫面的相同預設色號' : '已解除連動，只調整此畫面的部位';
    if (scope.textContent !== linkScope) scope.textContent = linkScope;

    for (const [id, { row, pick, chip, link }] of rows) {
      const linked = palette.isLinked(frame.scene, id);
      row.classList.toggle('is-current', id === role);
      pick.setAttribute('aria-pressed', String(id === role));
      chip.style.backgroundColor = rgb565ToHex(palette.value(frame.scene, id));
      link.setAttribute('aria-pressed', String(linked));
      link.title = linked ? '解除連動' : '恢復連動';
    }
    syncControls();
  }

  function selectRole(next, hit = nearestPixel(frame, next)) {
    role = next;
    pixel = hit;
    miniatures = relatedFrames.filter(other => other !== frame &&
      other.roles.some(id => factoryColor(id) === factoryColor(role))).slice(0, 2).map(other => {
      const figure = document.createElement('figure');
      const surface = document.createElement('canvas');
      surface.width = width;
      surface.height = height;
      surface.setAttribute('role', 'img');
      surface.setAttribute('aria-label', `${other.label} TFT 預覽`);
      const caption = document.createElement('figcaption');
      caption.textContent = other.label;
      figure.append(surface, caption);
      return { figure, canvas: surface, frame: other };
    });
    related.replaceChildren(...miniatures.map(({ figure }) => figure));
    syncHex();
    refresh();
  }

  function renderRows() {
    sceneName.textContent = frame.label;
    container.replaceChildren();
    rows.clear();
    for (const id of frame.roles) {
      const { label, defaultValue } = PALETTE_COLORS[id];
      const row = document.createElement('div');
      row.className = 'region-row';
      row.dataset.role = id;
      const pick = document.createElement('button');
      pick.className = 'region-pick';
      pick.type = 'button';
      const chip = document.createElement('span');
      chip.className = 'region-chip';
      chip.setAttribute('aria-hidden', 'true');
      const name = document.createElement('span');
      name.textContent = label;
      pick.append(chip, name);
      pick.addEventListener('click', () => { selectRole(id); onChange(); });

      const originalHex = document.createElement('code');
      originalHex.textContent = rgb565ToHex(defaultValue).toUpperCase();
      const link = document.createElement('button');
      link.className = 'link-toggle';
      link.type = 'button';
      link.setAttribute('aria-label', `${label}的色號連動`);
      const chain = document.createElement('span');
      chain.className = 'chain-icon';
      chain.setAttribute('aria-hidden', 'true');
      link.append(chain);
      link.addEventListener('click', () => {
        palette.toggleLink(frame.scene, id);
        selectRole(id);
        onChange();
      });
      row.append(pick, originalHex, link);
      rows.set(id, { row, pick, chip, link });
      container.append(row);
    }
  }

  canvas.addEventListener('click', event => {
    const bounds = canvas.getBoundingClientRect();
    const x = Math.floor((event.clientX - bounds.left) * width / bounds.width);
    const y = Math.floor((event.clientY - bounds.top) * height / bounds.height);
    if (!(x >= 0 && x < width && y >= 0 && y < height)) return;
    const hit = y * width + x;
    if (frame.pixels[hit] === literalRole) return;
    selectRole(frame.pixels[hit], hit);
    onChange();
  });
  swatch.addEventListener('input', () => {
    palette.edit(frame.scene, role, parseColor(swatch.value));
    syncHex();
    refresh();
    onChange();
  });
  hex.addEventListener('input', () => {
    const value = parseColor(hex.value);
    hex.setCustomValidity(value === null ? '請輸入 #RRGGBB 或 0xF800 格式的色碼。' : '');
    if (value === null) {
      hex.setAttribute('aria-invalid', 'true');
    } else {
      hex.removeAttribute('aria-invalid');
      palette.edit(frame.scene, role, value);
      refresh();
    }
    onChange();
  });
  hex.addEventListener('blur', () => { if (hex.validity.valid) syncHex(); });

  renderRows();
  selectRole(role, pixel);
  return {
    setMode(id) {
      const next = previewFrames.find(candidate => candidate.id === id);
      if (!next || next === frame) return;
      frame = next;
      const nextRole = frame.roles.includes(role) ? role :
        frame.roles.find(id => factoryColor(id) === factoryColor(role)) ?? frame.roles[0];
      renderRows();
      selectRole(nextRole);
      onChange();
    },
    load(colors, overrides) { palette.load(colors, overrides); syncHex(); refresh(); },
    reset() { palette.reset(); syncHex(); refresh(); },
    changes: palette.changes,
    sceneChanges: palette.sceneChanges,
    snapshot: palette.snapshot,
    baseline: palette.baseline,
    exportFile: palette.exportFile,
    importFile(text) { palette.importFile(text); syncHex(); refresh(); onChange(); },
    setBusy(next) { busy = next; syncControls(); },
    valid() { return hex.validity.valid; },
  };
}
