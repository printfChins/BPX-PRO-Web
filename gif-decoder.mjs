// GIF87a／GIF89a 解碼：逐幀合成完整畫面，處理透明色、交錯掃描與三種畫面處置方式。
// 不依賴瀏覽器的影像解碼 API，iPhone 的 Bluefy 也能使用。

const invalid = () => new Error('GIF 檔案損毀或格式不支援。');

// 瀏覽器把 0～10 毫秒的幀間隔當成 100 毫秒播放，這裡採用相同規則。
export function normalizeGifDelay(milliseconds) {
  return milliseconds <= 10 ? 100 : milliseconds;
}

export function isGif(bytes) {
  return bytes.length >= 6 && String.fromCharCode(...bytes.subarray(0, 6)).match(/^GIF8[79]a$/) !== null;
}

class Reader {
  constructor(bytes) {
    this.bytes = bytes;
    this.offset = 0;
  }

  byte() {
    if (this.offset >= this.bytes.length) throw invalid();
    return this.bytes[this.offset++];
  }

  u16() {
    return this.byte() | (this.byte() << 8);
  }

  take(length) {
    if (this.offset + length > this.bytes.length) throw invalid();
    const value = this.bytes.subarray(this.offset, this.offset + length);
    this.offset += length;
    return value;
  }

  colorTable(packed) {
    return this.take(3 * (1 << ((packed & 7) + 1)));
  }

  subBlocks() {
    const parts = [];
    let length = 0;
    for (let size = this.byte(); size !== 0; size = this.byte()) {
      const part = this.take(size);
      parts.push(part);
      length += size;
    }
    const data = new Uint8Array(length);
    let at = 0;
    for (const part of parts) {
      data.set(part, at);
      at += part.length;
    }
    return data;
  }

  skipSubBlocks() {
    for (let size = this.byte(); size !== 0; size = this.byte()) this.take(size);
  }
}

// 解出一個影像區塊的色彩索引。資料不足時以 0 補齊，與瀏覽器容錯方式相同。
function decodeLzw(data, minimumSize, pixelCount) {
  if (minimumSize < 2 || minimumSize > 8) throw invalid();
  const output = new Uint8Array(pixelCount);
  const clear = 1 << minimumSize;
  const end = clear + 1;
  const prefix = new Uint16Array(4096);
  const suffix = new Uint8Array(4096);
  const stack = new Uint8Array(4097);
  let size = minimumSize + 1;
  let mask = (1 << size) - 1;
  let available = clear + 2;
  let previous = -1;
  let first = 0;
  let bits = 0;
  let datum = 0;
  let written = 0;
  for (let code = 0; code < clear; code++) suffix[code] = code;

  for (let index = 0; index < data.length && written < pixelCount;) {
    datum |= data[index++] << bits;
    bits += 8;
    while (bits >= size && written < pixelCount) {
      let code = datum & mask;
      datum >>>= size;
      bits -= size;
      if (code === clear) {
        size = minimumSize + 1;
        mask = (1 << size) - 1;
        available = clear + 2;
        previous = -1;
        continue;
      }
      if (code === end) return output;
      if (previous === -1) {
        if (code >= clear) throw invalid();
        output[written++] = code;
        previous = first = code;
        continue;
      }
      const incoming = code;
      let top = 0;
      if (code >= available) {
        if (code !== available) throw invalid();
        stack[top++] = first;
        code = previous;
      }
      while (code >= clear) {
        stack[top++] = suffix[code];
        code = prefix[code];
      }
      first = suffix[code];
      stack[top++] = first;
      if (available < 4096) {
        prefix[available] = previous;
        suffix[available] = first;
        available++;
        if ((available & mask) === 0 && available < 4096) {
          size++;
          mask = (1 << size) - 1;
        }
      }
      previous = incoming;
      while (top > 0 && written < pixelCount) output[written++] = stack[--top];
    }
  }
  return output;
}

function deinterlace(indices, width, height) {
  const rows = new Uint8Array(indices.length);
  let source = 0;
  for (const [start, step] of [[0, 8], [4, 8], [2, 4], [1, 2]]) {
    for (let y = start; y < height; y += step) {
      rows.set(indices.subarray(source * width, (source + 1) * width), y * width);
      source++;
    }
  }
  return rows;
}

// 只讀區塊結構、不解壓縮，回傳尺寸與幀數，用來預估記憶體用量。
export function inspectGif(bytes) {
  if (!isGif(bytes)) throw invalid();
  const reader = new Reader(bytes);
  reader.take(6);
  const width = reader.u16();
  const height = reader.u16();
  const screen = reader.byte();
  reader.take(2);
  if (screen & 0x80) reader.colorTable(screen);
  let frames = 0;
  while (reader.offset < bytes.length) {
    const block = reader.byte();
    if (block === 0x3b) break;
    if (block === 0x21) {
      reader.byte();
      reader.skipSubBlocks();
    } else if (block === 0x2c) {
      reader.take(8);
      const packed = reader.byte();
      if (packed & 0x80) reader.colorTable(packed);
      reader.byte();
      reader.skipSubBlocks();
      frames++;
    } else {
      throw invalid();
    }
  }
  return { width, height, frames };
}

// 逐幀產生合成後的 RGBA 畫面。產出的 pixels 會被下一幀覆寫，呼叫端要自行複製。
export function* decodeGif(bytes, { maxFrames = Infinity } = {}) {
  if (!isGif(bytes)) throw invalid();
  const reader = new Reader(bytes);
  reader.take(6);
  const width = reader.u16();
  const height = reader.u16();
  const screen = reader.byte();
  reader.byte(); // 背景色索引：依瀏覽器做法以透明處理
  reader.byte();
  if (!width || !height || width * height > 16_777_216) throw invalid();
  const globalTable = screen & 0x80 ? reader.colorTable(screen) : null;
  const canvas = new Uint8ClampedArray(width * height * 4);
  let control = { delay: 0, transparent: -1, disposal: 0 };
  let pending = null;
  let count = 0;

  while (count < maxFrames) {
    const block = reader.offset < bytes.length ? reader.byte() : 0x3b;
    if (block === 0x3b) break;
    if (block === 0x21) {
      const label = reader.byte();
      if (label === 0xf9) {
        const data = reader.subBlocks();
        if (data.length >= 4) {
          control = {
            disposal: (data[0] >> 2) & 7,
            transparent: data[0] & 1 ? data[3] : -1,
            delay: (data[1] | (data[2] << 8)) * 10,
          };
        }
      } else {
        reader.skipSubBlocks();
      }
      continue;
    }
    if (block !== 0x2c) throw invalid();

    const left = reader.u16();
    const top = reader.u16();
    const frameWidth = reader.u16();
    const frameHeight = reader.u16();
    const packed = reader.byte();
    const table = packed & 0x80 ? reader.colorTable(packed) : globalTable;
    const minimumSize = reader.byte();
    const data = reader.subBlocks();
    if (!table) throw invalid();

    // 上一幀的處置方式在畫下一幀之前才套用。
    if (pending?.disposal === 2) {
      for (let y = pending.top; y < pending.bottom; y++) {
        canvas.fill(0, (y * width + pending.left) * 4, (y * width + pending.right) * 4);
      }
    } else if (pending?.disposal === 3 && pending.saved) {
      canvas.set(pending.saved);
    }
    const saved = control.disposal === 3 ? canvas.slice() : null;

    let indices = decodeLzw(data, minimumSize, frameWidth * frameHeight);
    if (packed & 0x40) indices = deinterlace(indices, frameWidth, frameHeight);
    const right = Math.min(width, left + frameWidth);
    const bottom = Math.min(height, top + frameHeight);
    const colors = table.length / 3;
    for (let y = top; y < bottom; y++) {
      for (let x = left; x < right; x++) {
        const index = indices[(y - top) * frameWidth + (x - left)];
        if (index === control.transparent || index >= colors) continue;
        const at = (y * width + x) * 4;
        canvas[at] = table[index * 3];
        canvas[at + 1] = table[index * 3 + 1];
        canvas[at + 2] = table[index * 3 + 2];
        canvas[at + 3] = 255;
      }
    }
    yield { width, height, pixels: canvas, delay: normalizeGifDelay(control.delay) };
    count++;
    pending = { disposal: control.disposal, saved, left, top, right, bottom };
    control = { delay: 0, transparent: -1, disposal: 0 };
  }
}
