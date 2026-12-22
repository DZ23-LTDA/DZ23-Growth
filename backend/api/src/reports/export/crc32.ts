/**
 * F6-A5: CRC-32 (IEEE 802.3, polinômio refletido 0xEDB88320), o mesmo do ZIP.
 * Valor de verificação: "123456789" → 0xCBF43926. Resultado sempre sem sinal.
 */
const table = (() => {
  const values = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    values[n] = c >>> 0;
  }
  return values;
})();

export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) {
    crc = table[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
