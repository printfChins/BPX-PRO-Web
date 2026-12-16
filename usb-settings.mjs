import { crc32 } from './crc32.mjs';
import { isSettingsReply, SettingsClient, USB_SETTINGS } from './settings.mjs?v=20261216-bpx-usb-settings';

const replyPattern = /^BPX1<([0-9a-f]{40})\r?$/i;
// 開機畫面上傳：OTA v1 封包加上小端序 CRC-32，與設定指令共用同一條 USB 序列連線。
const transferPattern = /^BPXO<([0-9a-f]{40})\r?$/i;
const USB_TRANSFER_WINDOW = 4;
const textEncoder = new TextEncoder();
const controlPacket = command => Uint8Array.of(0xc1, 1, command, crypto.getRandomValues(new Uint8Array(1))[0], 0, 0, 0, 0);

// product 為 'pro' 或 'bpx'。一代 BPX 的識別回覆是「BPX 版本」，BPX PRO 只回覆版本，以此區分兩代產品。
export async function connectUsbConfiguration(port, {
  probeTimeout = 900, probeAttempts = 3, onDisconnect = () => {}, product = 'pro',
} = {}) {
  await port.open({ baudRate: 115200 });
  let reader, writer;
  try {
    reader = port.readable.getReader();
    writer = port.writable.getWriter();
  } catch (error) {
    reader?.releaseLock();
    await port.close().catch(() => {});
    throw error;
  }

  let pending;
  let transferPending;
  let closed;
  let readError;
  let identified = false;
  let line = '';
  const decoder = new TextDecoder();

  function settle(value, error) {
    if (!pending) return;
    const { resolve, reject, timer } = pending;
    pending = undefined;
    clearTimeout(timer);
    if (error) reject(error);
    else resolve(value);
  }

  const readLoop = (async () => {
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        const lines = (line + decoder.decode(chunk.value, { stream: true })).split('\n');
        line = lines.pop().slice(-256);
        for (const received of lines) {
          const transfer = transferPattern.exec(received);
          if (transfer && transferPending) {
            const reply = new DataView(fromHex(transfer[1]).buffer);
            const { packet } = transferPending;
            if (reply.getUint8(0) === packet[0] && reply.getUint8(1) === packet[1]) settleTransfer(reply);
            continue;
          }
          const match = replyPattern.exec(received);
          if (!match || !pending) continue;
          const response = new DataView(fromHex(match[1]).buffer);
          if (isSettingsReply(response, pending.packet, pending.saving)) settle(response);
        }
      }
      readError = new Error('USB 已中斷，請重新連線。');
    } catch (error) {
      readError = error;
    }
    settle(null, readError);
    settleTransfer(null);
    if (identified && !closed) onDisconnect();
  })();

  function settleTransfer(value) {
    if (!transferPending) return;
    const { resolve, timer } = transferPending;
    transferPending = undefined;
    clearTimeout(timer);
    resolve(value);
  }

  function writeTransfer(packet) {
    if (readError) return Promise.reject(readError);
    if (closed) return Promise.reject(new Error('USB 已中斷，請重新連線。'));
    const line = new Uint8Array(packet.length + 4);
    line.set(packet);
    new DataView(line.buffer).setUint32(packet.length, crc32(packet, 0), true);
    return writer.write(textEncoder.encode(`\nBPXO>${toHex(line)}\n`));
  }

  // 回傳裝置的 20 bytes 狀態；逾時回傳 null，由呼叫端決定是否重送。
  function exchangeTransfer(packet, timeout = 1500) {
    if (transferPending) return Promise.reject(new Error('USB 傳輸忙碌。'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => settleTransfer(null), timeout);
      transferPending = { packet, resolve, timer };
      writeTransfer(packet).catch(error => {
        if (transferPending?.packet !== packet) return;
        clearTimeout(timer);
        transferPending = undefined;
        reject(error);
      });
    }).then(value => {
      if (value === null && readError) throw readError;
      return value;
    });
  }

  function exchange(packet, saving = false, timeout = saving ? 5500 : 1600) {
    if (readError) return Promise.reject(readError);
    if (closed || pending) return Promise.reject(new Error('USB 設定連線忙碌。'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => settle(null, new DOMException('等待 USB 設定回覆逾時。', 'TimeoutError')), timeout);
      pending = { packet, saving, timer, resolve, reject };
      writer.write(textEncoder.encode(`\nBPX1>${toHex(packet)}\n`)).catch(error => {
        if (pending?.packet === packet) settle(null, error);
      });
    });
  }

  function disconnect(release = true) {
    if (!closed) {
      // Notify a running app before releasing the browser's exclusive hold on the port.
      const releaseRequest = release && !pending && !readError ?
        exchange(controlPacket(USB_SETTINGS.release), false, 250).catch(() => {}) : undefined;
      closed = (async () => {
        await releaseRequest;
        settle(null, new Error('USB 已中斷，請重新連線。'));
        // Cancel the outstanding read before closing a native Web Serial port.
        await reader.cancel().catch(() => {});
        await readLoop;
        reader.releaseLock();
        writer.releaseLock();
        await port.close();
      })();
    }
    return closed;
  }

  async function identify() {
    // The controller enumerates before the app starts serving settings during boot.
    for (let attempt = 1; ; attempt++) {
      try {
        return await exchange(controlPacket(USB_SETTINGS.identify), false, probeTimeout);
      } catch (error) {
        if (error.name !== 'TimeoutError' || attempt >= probeAttempts) throw error;
      }
    }
  }

  try {
    const reply = await identify();
    const identity = decoder.decode(new Uint8Array(reply.buffer, reply.byteOffset + 6, 14)).split('\0')[0];
    const bpx = /^BPX (V\d+\.\d+\.\d+)$/.exec(identity);
    const pro = /^V\d+\.\d+\.\d+$/.test(identity);
    const wantsBpx = product === 'bpx';
    if (reply.getUint8(4) !== 0 || (!bpx && !pro)) {
      throw new Error(`USB 裝置未回報相容的${wantsBpx ? '一代 BPX ' : ' BPX PRO '}韌體版本。`);
    }
    if (wantsBpx && !bpx) throw new Error('這台裝置是 BPX PRO，請改用 BPX PRO 頁面。');
    if (!wantsBpx && bpx) throw new Error('這台裝置是一代 BPX，請改用一代 BPX 頁面。');
    if (readError) throw readError;
    identified = true;
    const version = bpx ? bpx[1] : identity;
    const configuration = new SettingsClient(exchange, undefined, { bpx: wantsBpx });
    if (wantsBpx) return { version, configuration, disconnect };
    const transfer = { windowPackets: USB_TRANSFER_WINDOW, maxData: 240, exchange: exchangeTransfer, send: writeTransfer };
    return { version, configuration, transfer, disconnect };
  } catch (error) {
    await disconnect(false);
    if (error.name === 'TimeoutError') return null;
    throw error;
  }
}

function toHex(bytes) {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

function fromHex(text) {
  return Uint8Array.from(text.match(/../g), pair => Number.parseInt(pair, 16));
}
