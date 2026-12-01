/**
 * Deterministic hashing for assignment. MurmurHash3 (x86, 32-bit) over UTF-8
 * bytes: fast, well distributed, and trivial to port to other languages, so a
 * backend in any language can reproduce assignments exactly.
 */

function utf8Bytes(str: string): Uint8Array {
  return new TextEncoder().encode(str);
}

export function murmur3(key: string, seed = 0): number {
  const data = utf8Bytes(key);
  const len = data.length;
  const nblocks = len >> 2;
  const c1 = 0xcc9e2d51;
  const c2 = 0x1b873593;
  let h1 = seed >>> 0;

  for (let i = 0; i < nblocks; i++) {
    const o = i * 4;
    let k1 = data[o] | (data[o + 1] << 8) | (data[o + 2] << 16) | (data[o + 3] << 24);
    k1 = Math.imul(k1, c1);
    k1 = (k1 << 15) | (k1 >>> 17);
    k1 = Math.imul(k1, c2);
    h1 ^= k1;
    h1 = (h1 << 13) | (h1 >>> 19);
    h1 = (Math.imul(h1, 5) + 0xe6546b64) | 0;
  }

  // Tail bytes (equivalent to the canonical fall-through switch).
  const tail = nblocks * 4;
  const rem = len & 3;
  if (rem > 0) {
    let k1 = 0;
    if (rem === 3) k1 ^= data[tail + 2] << 16;
    if (rem >= 2) k1 ^= data[tail + 1] << 8;
    k1 ^= data[tail];
    k1 = Math.imul(k1, c1);
    k1 = (k1 << 15) | (k1 >>> 17);
    k1 = Math.imul(k1, c2);
    h1 ^= k1;
  }

  h1 ^= len;
  h1 ^= h1 >>> 16;
  h1 = Math.imul(h1, 0x85ebca6b);
  h1 ^= h1 >>> 13;
  h1 = Math.imul(h1, 0xc2b2ae35);
  h1 ^= h1 >>> 16;
  return h1 >>> 0;
}

/** Map a string to a uniform bucket in [0, 1). */
export function bucket(key: string): number {
  return murmur3(key) / 4294967296;
}
