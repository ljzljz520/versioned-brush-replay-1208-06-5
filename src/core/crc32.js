// CRC-32 (IEEE 802.3, reflected poly 0xEDB88320) over a run of chunks.
// chunks: Uint8Array[] — accepts a stack of segments so upstream byte-breaking
// never needs to allocate a joined buffer.
const TABLE = new Int32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
  TABLE[n] = c;
}

export function crc32(chunks) {
  let c = -1;
  if (chunks instanceof Uint8Array) chunks = [chunks];
  for (let s = 0; s < chunks.length; s++) {
    const b = chunks[s];
    for (let i = 0; i < b.length; i++) c = (c >>> 8) ^ TABLE[(c ^ b[i]) & 0xff];
  }
  return (c ^ -1) >>> 0;
}

// Update-style variant for incremental consumers.
export function crc32Init() {
  return -1;
}
export function crc32Update(state, chunk) {
  let c = state;
  for (let i = 0; i < chunk.length; i++) c = (c >>> 8) ^ TABLE[(c ^ chunk[i]) & 0xff];
  return c;
}
export function crc32Final(state) {
  return (state ^ -1) >>> 0;
}
