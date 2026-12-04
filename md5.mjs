// OTA v1 requires the 16-byte MD5 digest. Web Crypto does not expose MD5.
const shifts = [
  [7, 12, 17, 22], [5, 9, 14, 20], [4, 11, 16, 23], [6, 10, 15, 21],
];
const constants = Array.from({ length: 64 }, (_, index) =>
  Math.floor(0x100000000 * Math.abs(Math.sin(index + 1))));

export function md5(bytes) {
  const padded = new Uint8Array(Math.ceil((bytes.length + 9) / 64) * 64);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, bytes.length * 8, true);
  view.setUint32(padded.length - 4, Math.floor(bytes.length / 0x20000000), true);

  let stateA = 0x67452301;
  let stateB = 0xefcdab89;
  let stateC = 0x98badcfe;
  let stateD = 0x10325476;

  for (let block = 0; block < padded.length; block += 64) {
    let a = stateA;
    let b = stateB;
    let c = stateC;
    let d = stateD;
    for (let index = 0; index < 64; index++) {
      let mix;
      let word;
      if (index < 16) {
        mix = (b & c) | (~b & d);
        word = index;
      } else if (index < 32) {
        mix = (b & d) | (c & ~d);
        word = (5 * index + 1) % 16;
      } else if (index < 48) {
        mix = b ^ c ^ d;
        word = (3 * index + 5) % 16;
      } else {
        mix = c ^ (b | ~d);
        word = (7 * index) % 16;
      }

      const sum = (a + mix + constants[index] + view.getUint32(block + word * 4, true)) | 0;
      const shift = shifts[index >> 4][index % 4];
      const rotated = (sum << shift) | (sum >>> (32 - shift));
      a = d;
      d = c;
      c = b;
      b = (b + rotated) | 0;
    }
    stateA = (stateA + a) | 0;
    stateB = (stateB + b) | 0;
    stateC = (stateC + c) | 0;
    stateD = (stateD + d) | 0;
  }

  const digest = new DataView(new ArrayBuffer(16));
  for (const [index, value] of [stateA, stateB, stateC, stateD].entries()) {
    digest.setUint32(index * 4, value, true);
  }
  return new Uint8Array(digest.buffer);
}
