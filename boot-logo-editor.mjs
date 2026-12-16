// 開機畫面編輯器：載入圖片或 GIF、調整構圖與色彩，即時預覽 160×80 RGB565 的裝置效果。
import { decodeGif, inspectGif, isGif } from './gif-decoder.mjs';
import {
  adjustToRgb565, buildTimeline, encodeBootLogo, LOGO_HEIGHT, LOGO_MAX_PLAY_MS, LOGO_WIDTH, rgb565ToRgba,
} from './boot-logo.mjs?v=20261216-device-preview';

const MAX_FILE_BYTES = 30 * 1024 * 1024;
const MAX_GIF_FRAMES = 600;
// 所有來源幀合計的像素上限，避免長 GIF 用盡瀏覽器記憶體。
const SOURCE_PIXEL_BUDGET = 24_000_000;
const MAX_STILL_SIDE = 1600;
const ENCODE_DELAY_MS = 250;
const REPLAY_PAUSE_MS = 700;
const DEFAULT_STILL_MS = 1600;

const defaults = () => ({
  fit: 'cover', zoom: 100, panX: 0, panY: 0, rotation: 0, flipX: false, flipY: false,
  background: '#000000', brightness: 0, contrast: 0, saturation: 100, dither: false,
  start: 0, end: Infinity, step: 1, speed: 1, plays: 1, stillMs: DEFAULT_STILL_MS,
});

function canvas(width, height) {
  const element = document.createElement('canvas');
  element.width = width;
  element.height = height;
  return element;
}

function downscaled(source, width, height, scale) {
  const target = canvas(Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale)));
  const context = target.getContext('2d');
  context.imageSmoothingQuality = 'high';
  context.drawImage(source, 0, 0, target.width, target.height);
  return target;
}

async function loadGif(bytes) {
  const { width, height, frames } = inspectGif(bytes);
  // 依幀數與像素預算決定保存來源幀的縮放比例。
  const scale = Math.min(1, Math.sqrt(SOURCE_PIXEL_BUDGET / (width * height * Math.min(frames, MAX_GIF_FRAMES))));
  const full = canvas(width, height);
  const decoded = [];
  for (const frame of decodeGif(bytes, { maxFrames: MAX_GIF_FRAMES })) {
    full.getContext('2d').putImageData(new ImageData(frame.pixels, width, height), 0, 0);
    decoded.push({ image: downscaled(full, width, height, scale), delay: frame.delay });
    // 每 20 幀讓出主執行緒，讓頁面保持回應。
    if (decoded.length % 20 === 0) await new Promise(resolve => setTimeout(resolve));
  }
  if (!decoded.length) throw new Error('GIF 沒有可顯示的畫面。');
  return { frames: decoded, width, height, animated: decoded.length > 1 };
}

async function loadStill(file) {
  let bitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch (error) {
    throw new Error('無法讀取這張圖片。請使用 JPG、PNG、GIF、WebP 或 BMP。', { cause: error });
  }
  const scale = Math.min(1, MAX_STILL_SIDE / Math.max(bitmap.width, bitmap.height));
  const image = downscaled(bitmap, bitmap.width, bitmap.height, scale);
  const result = { frames: [{ image, delay: DEFAULT_STILL_MS }], width: bitmap.width, height: bitmap.height, animated: false };
  bitmap.close?.();
  return result;
}

export function createBootLogoEditor(root, { onChange = () => {} } = {}) {
  const $ = id => root.querySelector(`#${id}`);
  const preview = $('logo-preview');
  const stage = $('logo-stage');
  const fileInput = $('logo-file');
  const fields = {
    zoom: $('logo-zoom'), background: $('logo-background'), brightness: $('logo-brightness'),
    contrast: $('logo-contrast'), saturation: $('logo-saturation'), dither: $('logo-dither'),
    start: $('logo-start'), end: $('logo-end'), step: $('logo-step'), speed: $('logo-speed'),
    plays: $('logo-plays'), still: $('logo-still-seconds'),
  };
  const work = canvas(LOGO_WIDTH, LOGO_HEIGHT);
  const workContext = work.getContext('2d', { willReadFrequently: true });
  const previewContext = preview.getContext('2d');
  const previewImage = new ImageData(LOGO_WIDTH, LOGO_HEIGHT);

  let source = null;
  let sourceName = '';
  let state = defaults();
  let version = 0;
  let cache = new Map();
  let timeline = null;
  let encoded = null;
  let encodeTimer;
  let playing = true;
  let busy = false;
  let animation = { frame: 0, play: 0, timer: undefined };

  function currentTimeline() {
    if (!source) return null;
    if (!source.animated) {
      return { frames: [{ index: 0, delay: state.stillMs }], duration: state.stillMs, plays: 1, maxPlays: 1, truncated: false };
    }
    return buildTimeline(source.frames.map(frame => frame.delay), {
      start: state.start, end: state.end, step: state.step, speed: state.speed, plays: state.plays,
    });
  }

  // 依目前設定把一個來源幀畫成 160×80 RGB565。
  function render(index) {
    if (cache.has(index)) return cache.get(index);
    const { image } = source.frames[index];
    const turned = state.rotation % 2 === 1;
    const width = turned ? source.height : source.width;
    const height = turned ? source.width : source.height;
    const fit = state.fit === 'cover' ? Math.max(LOGO_WIDTH / width, LOGO_HEIGHT / height) :
      Math.min(LOGO_WIDTH / width, LOGO_HEIGHT / height);
    // 來源可能已縮小，換算回原始尺寸的比例。
    const scale = fit * state.zoom / 100 * (source.width / image.width);
    workContext.save();
    workContext.fillStyle = state.background;
    workContext.fillRect(0, 0, LOGO_WIDTH, LOGO_HEIGHT);
    workContext.translate(LOGO_WIDTH / 2 + state.panX, LOGO_HEIGHT / 2 + state.panY);
    workContext.scale(state.flipX ? -1 : 1, state.flipY ? -1 : 1);
    workContext.rotate(state.rotation * Math.PI / 2);
    workContext.scale(scale, scale);
    workContext.imageSmoothingEnabled = true;
    workContext.imageSmoothingQuality = 'high';
    workContext.drawImage(image, -image.width / 2, -image.height / 2);
    workContext.restore();
    const pixels = adjustToRgb565(workContext.getImageData(0, 0, LOGO_WIDTH, LOGO_HEIGHT).data, state);
    cache.set(index, pixels);
    return pixels;
  }

  function draw(index) {
    if (!source) {
      previewContext.fillStyle = '#000';
      previewContext.fillRect(0, 0, LOGO_WIDTH, LOGO_HEIGHT);
      return;
    }
    rgb565ToRgba(render(index), previewImage.data);
    previewContext.putImageData(previewImage, 0, 0);
  }

  function showTimelinePosition() {
    const label = $('logo-timeline');
    if (!timeline) {
      label.textContent = '—';
      return;
    }
    const count = timeline.frames.length;
    label.textContent = count > 1 ? `第 ${animation.frame + 1} / ${count} 幀` +
      (timeline.plays > 1 ? `・第 ${animation.play + 1} / ${timeline.plays} 次` : '') : '靜態畫面';
  }

  function stopAnimation() {
    clearTimeout(animation.timer);
    animation.timer = undefined;
  }

  function step() {
    if (!timeline) return;
    const frame = timeline.frames[animation.frame];
    draw(frame.index);
    showTimelinePosition();
    if (!playing || timeline.frames.length < 2 && timeline.plays < 2) return;
    animation.timer = setTimeout(() => {
      animation.frame++;
      let pause = 0;
      if (animation.frame >= timeline.frames.length) {
        animation.frame = 0;
        animation.play++;
        if (animation.play >= timeline.plays) {
          animation.play = 0;
          pause = REPLAY_PAUSE_MS;
        }
      }
      animation.timer = setTimeout(step, pause);
    }, frame.delay);
  }

  function restartAnimation() {
    stopAnimation();
    animation.frame = Math.min(animation.frame, Math.max(0, (timeline?.frames.length ?? 1) - 1));
    if (animation.play >= (timeline?.plays ?? 1)) animation.play = 0;
    step();
  }

  // 設定改變：清除快取，立即重畫目前幀，稍後重新壓縮以更新檔案大小。
  function changed({ restart = false } = {}) {
    version++;
    cache = new Map();
    timeline = currentTimeline();
    encoded = null;
    if (restart) animation = { ...animation, frame: 0, play: 0 };
    restartAnimation();
    clearTimeout(encodeTimer);
    if (source) encodeTimer = setTimeout(encode, ENCODE_DELAY_MS);
    syncControls();
    onChange();
  }

  function encode() {
    clearTimeout(encodeTimer);
    if (!source || encoded?.version === version) return encoded;
    const frames = timeline.frames.map(({ index, delay }) => ({ pixels: render(index), delay }));
    encoded = { version, file: encodeBootLogo(frames, { plays: timeline.plays }), timeline };
    onChange();
    return encoded;
  }

  function syncControls() {
    const animated = Boolean(source?.animated);
    root.querySelector('#logo-animation').hidden = !animated;
    root.querySelector('#logo-still').hidden = animated;
    stage.dataset.empty = String(!source);
    for (const button of root.querySelectorAll('[data-fit]')) {
      button.setAttribute('aria-pressed', String(button.dataset.fit === state.fit));
    }
    for (const button of root.querySelectorAll('[data-flip]')) {
      button.setAttribute('aria-pressed', String(state[button.dataset.flip]));
    }
    fields.zoom.value = state.zoom;
    fields.background.value = state.background;
    fields.brightness.value = state.brightness;
    fields.contrast.value = state.contrast;
    fields.saturation.value = state.saturation;
    fields.dither.checked = state.dither;
    fields.still.value = state.stillMs / 1000;
    fields.speed.value = String(state.speed);
    fields.step.value = String(state.step);
    if (animated) {
      const last = source.frames.length;
      fields.start.max = fields.end.max = last;
      fields.start.value = state.start + 1;
      fields.end.value = Math.min(state.end, last - 1) + 1;
      fields.plays.max = timeline?.maxPlays ?? 1;
      fields.plays.value = timeline?.plays ?? 1;
    }
    for (const output of root.querySelectorAll('output[data-for]')) {
      const input = fields[output.dataset.for];
      const value = Number(input.value);
      output.textContent = output.dataset.for === 'zoom' || output.dataset.for === 'saturation' ? `${value}%` :
        output.dataset.for === 'still' ? `${value.toFixed(1)} 秒` : value > 0 ? `+${value}` : String(value);
    }
    const disabled = busy || !source;
    for (const control of root.querySelectorAll('[data-editor-control]')) control.disabled = disabled;
    $('logo-choose').disabled = busy;
    $('logo-choose-empty').disabled = busy;
    $('logo-play').disabled = !timeline || (timeline.frames.length < 2 && timeline.plays < 2);
    $('logo-play').textContent = playing ? '暫停' : '播放';
    $('logo-play').setAttribute('aria-pressed', String(!playing));
    $('logo-source').textContent = source ? `${sourceName}・${source.width} × ${source.height}` +
      (source.animated ? `・${source.frames.length} 幀` : '') : '尚未選擇圖片';
  }

  async function load(file) {
    if (busy) return;
    if (file.size > MAX_FILE_BYTES) throw new Error('圖片超過 30 MB，請先縮小後再選擇。');
    const bytes = new Uint8Array(await file.arrayBuffer());
    const loaded = isGif(bytes) ? await loadGif(bytes) : await loadStill(file);
    source = loaded;
    sourceName = file.name || '圖片';
    state = { ...defaults(), end: loaded.frames.length - 1 };
    stopAnimation();
    animation = { frame: 0, play: 0, timer: undefined };
    changed({ restart: true });
  }

  function set(patch, options) {
    state = { ...state, ...patch };
    changed(options);
  }

  // ---- 互動 ----

  const pointers = new Map();
  let pinch;

  function outputScale() {
    const box = preview.getBoundingClientRect();
    return box.width ? LOGO_WIDTH / box.width : 1;
  }

  preview.addEventListener('pointerdown', event => {
    if (!source || busy) return;
    preview.setPointerCapture(event.pointerId);
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      pinch = { distance: Math.hypot(a.x - b.x, a.y - b.y), zoom: state.zoom };
    }
  });
  preview.addEventListener('pointermove', event => {
    const previous = pointers.get(event.pointerId);
    if (!previous) return;
    const next = { x: event.clientX, y: event.clientY };
    pointers.set(event.pointerId, next);
    if (pointers.size === 2 && pinch) {
      const [a, b] = [...pointers.values()];
      const zoom = Math.round(pinch.zoom * Math.hypot(a.x - b.x, a.y - b.y) / Math.max(1, pinch.distance));
      set({ zoom: Math.min(400, Math.max(25, zoom)) });
      return;
    }
    const scale = outputScale();
    set({ panX: state.panX + (next.x - previous.x) * scale, panY: state.panY + (next.y - previous.y) * scale });
  });
  const release = event => {
    pointers.delete(event.pointerId);
    if (pointers.size < 2) pinch = undefined;
  };
  preview.addEventListener('pointerup', release);
  preview.addEventListener('pointercancel', release);
  preview.addEventListener('wheel', event => {
    if (!source || busy) return;
    event.preventDefault();
    const zoom = Math.round(state.zoom * Math.exp(-event.deltaY / 500));
    set({ zoom: Math.min(400, Math.max(25, zoom)) });
  }, { passive: false });
  preview.addEventListener('keydown', event => {
    if (!source || busy) return;
    const moves = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
    const move = moves[event.key];
    if (!move) return;
    event.preventDefault();
    const distance = event.shiftKey ? 10 : 1;
    set({ panX: state.panX + move[0] * distance, panY: state.panY + move[1] * distance });
  });

  for (const button of root.querySelectorAll('[data-fit]')) {
    button.addEventListener('click', () => set({ fit: button.dataset.fit, zoom: 100, panX: 0, panY: 0 }));
  }
  for (const button of root.querySelectorAll('[data-flip]')) {
    button.addEventListener('click', () => set({ [button.dataset.flip]: !state[button.dataset.flip] }));
  }
  for (const button of root.querySelectorAll('[data-rotate]')) {
    button.addEventListener('click', () => set({ rotation: (state.rotation + Number(button.dataset.rotate) + 4) % 4 }));
  }
  $('logo-center').addEventListener('click', () => set({ panX: 0, panY: 0 }));
  fields.zoom.addEventListener('input', () => set({ zoom: fields.zoom.valueAsNumber }));
  fields.background.addEventListener('input', () => set({ background: fields.background.value }));
  for (const key of ['brightness', 'contrast', 'saturation']) {
    fields[key].addEventListener('input', () => set({ [key]: fields[key].valueAsNumber }));
  }
  fields.dither.addEventListener('change', () => set({ dither: fields.dither.checked }));
  fields.still.addEventListener('input', () => set({ stillMs: Math.round(fields.still.valueAsNumber * 1000) }));
  fields.speed.addEventListener('change', () => set({ speed: Number(fields.speed.value) }, { restart: true }));
  fields.step.addEventListener('change', () => set({ step: Number(fields.step.value) }, { restart: true }));
  fields.plays.addEventListener('change', () => {
    const plays = Math.round(fields.plays.valueAsNumber);
    if (Number.isFinite(plays)) set({ plays }, { restart: true });
  });
  const frameRange = () => {
    const last = source.frames.length - 1;
    let start = Math.round(fields.start.valueAsNumber) - 1;
    let end = Math.round(fields.end.valueAsNumber) - 1;
    if (!Number.isFinite(start)) start = state.start;
    if (!Number.isFinite(end)) end = state.end;
    start = Math.min(last, Math.max(0, start));
    end = Math.min(last, Math.max(start, end));
    set({ start, end }, { restart: true });
  };
  fields.start.addEventListener('change', frameRange);
  fields.end.addEventListener('change', frameRange);
  $('logo-play').addEventListener('click', () => {
    playing = !playing;
    restartAnimation();
    syncControls();
  });

  const choose = () => fileInput.click();
  $('logo-choose').addEventListener('click', choose);
  $('logo-choose-empty').addEventListener('click', choose);
  stage.addEventListener('dragover', event => {
    if (busy || ![...(event.dataTransfer?.types ?? [])].includes('Files')) return;
    event.preventDefault();
    stage.dataset.dragging = 'true';
  });
  stage.addEventListener('dragleave', () => { delete stage.dataset.dragging; });

  draw(0);
  syncControls();

  return {
    load,
    // 拖放與檔案選擇交給頁面處理，才能統一顯示錯誤訊息。
    onFile(handler) {
      fileInput.addEventListener('change', () => {
        const file = fileInput.files?.[0];
        fileInput.value = '';
        if (file) handler(file);
      });
      stage.addEventListener('drop', event => {
        delete stage.dataset.dragging;
        // 一律攔下，避免瀏覽器直接開啟拖入的檔案而離開頁面。
        event.preventDefault();
        const file = event.dataTransfer?.files?.[0];
        if (file && !busy) handler(file);
      });
    },
    hasImage: () => Boolean(source),
    reset() {
      if (!source) return;
      state = { ...defaults(), end: source.frames.length - 1 };
      changed({ restart: true });
    },
    // 回傳 { file, timeline }；必要時立即完成壓縮。
    build() { return encode(); },
    summary() {
      if (!source || !timeline) return null;
      return {
        size: encoded?.version === version ? encoded.file.length : null,
        duration: timeline.duration * timeline.plays,
        frames: timeline.frames.length,
        truncated: timeline.truncated || timeline.duration * state.plays > LOGO_MAX_PLAY_MS,
      };
    },
    setBusy(value) {
      if (busy === value) return;
      busy = value;
      syncControls();
    },
  };
}
