// Worker: verify CRCs for a run of segments. Reads the tape file itself and
// only receives (pos, bodyLen, crcStored) triples, so a 60 MiB tape is never
// copied into a worker.
import fs from 'node:fs';
import { parentPort } from 'node:worker_threads';
import { crc32Update } from '../core/crc32.js';

parentPort.on('message', (e) => {
  const { id, file, segs } = e;
  const buf = new Uint8Array(fs.readFileSync(file));
  const bad = [];
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i];
    let c = -1;
    c = crc32Update(c, buf.subarray(s.pos, s.pos + 6));
    c = crc32Update(c, buf.subarray(s.pos + 10, s.pos + 10 + s.bodyLen));
    if (((c ^ -1) >>> 0) !== s.crcStored) bad.push(s.pos);
  }
  parentPort.postMessage({ id, bad, verified: segs.length });
});
