// Older Web Bluetooth implementations expose only writeValue. Never replay a
// rejected write through another API: the peripheral may already have received it.
export function writeBleCommand(characteristic, packet) {
  if (typeof characteristic.writeValueWithResponse === 'function') {
    return characteristic.writeValueWithResponse(packet);
  }
  if (typeof characteristic.writeValue === 'function') return characteristic.writeValue(packet);
  throw new Error('此瀏覽器無法寫入藍牙指令。請更新瀏覽器後重新連線。');
}
