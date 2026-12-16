// 模擬一代 BPX V2.1.0 的 USB 設定通道：一行一筆 `BPX1>` 請求，回覆 `BPX1<`，中間夾雜主控台記錄。
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export class BpxUsbPort {
  requests = [];
  values = new Map([[1, 2], [2, 2000], [3, 30], [4, 0], [5, 300], [6, 2500], [7, 100], [8, 0], [9, 0]]);
  draft = new Map();
  controller;
  closed = 0;

  constructor({ identity = 'BPX V2.1.0', running = true } = {}) {
    this.identity = identity;
    this.running = running;
  }

  async open({ baudRate }) {
    if (baudRate !== 115200) throw new Error('Unexpected baud rate');
    this.readable = new ReadableStream({ start: controller => { this.controller = controller; } });
    this.writable = new WritableStream({ write: bytes => this.request(decoder.decode(bytes)) });
  }

  async close() { this.closed++; }

  request(line) {
    const match = /^\nBPX1>([0-9a-f]{16})\n$/i.exec(line);
    if (!match) throw new Error(`Unexpected USB line ${JSON.stringify(line)}`);
    const [magic, wire, command, sequence, parameter, lo, hi, high] = Buffer.from(match[1], 'hex');
    if (magic !== 0xc1 || wire !== 1) throw new Error('Unexpected USB header');
    this.requests.push(command);
    if (!this.running) return;

    const reply = new Uint8Array(20);
    reply.set([0xc2, 1, command, sequence, 0, parameter]);
    const view = new DataView(reply.buffer);
    const value = lo | hi << 8 | high << 16;
    switch (command) {
      case 0x30: reply.set(encoder.encode(this.identity), 6); break;
      case 0x31: {
        const v = id => this.values.get(id);
        reply.set([v(1)], 6);
        view.setUint16(7, v(2), true);
        reply.set([v(3), v(4)], 9);
        view.setUint16(11, v(5), true);
        view.setUint16(13, v(6), true);
        view.setUint16(15, v(7), true);
        reply.set([v(8), v(9)], 17);
        break;
      }
      case 1: break;
      case 2:
        if (!this.values.has(parameter)) reply[4] = 6;
        else this.draft.set(parameter, value);
        break;
      case 3:
        reply[4] = 1;
        this.send(reply);
        for (const [id, saved] of this.draft) this.values.set(id, saved);
        this.draft.clear();
        reply[4] = 2;
        break;
      case 5: case 0x32: this.draft.clear(); break;
      default: reply[4] = 5;
    }
    this.send(reply);
  }

  send(reply) {
    const frame = `I (88) NimBLE: GAP procedure initiated\r\nBPX1<${Buffer.from(reply).toString('hex')}\n`;
    this.controller.enqueue(encoder.encode(frame));
  }
}
