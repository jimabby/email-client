/**
 * A decompression limit for OpenPGP.js 5 on the phone.
 *
 * A compressed packet of zeros expands about a thousand to one, so a message
 * of a few megabytes can expand to gigabytes, and OpenPGP.js 5 (the version
 * that runs without WebCrypto) has no setting to stop it. Anyone with the
 * user's public key could make the app run out of memory the moment the
 * message is opened.
 *
 * Before OpenPGP.js inflates a compressed packet, its DEFLATE stream is
 * measured here: Huffman symbols are decoded and their lengths summed, but no
 * output is produced. A back-reference adds its length without needing the
 * window it copies from, so measuring costs a little CPU and no memory. Only
 * a packet that stays under the limit is then inflated for real.
 *
 * BZip2 is refused outright: OpenPGP.js inflates it in one allocation that
 * nothing can bound, and no common client sends it (OpenPGP.js cannot even
 * produce it; GnuPG prefers ZIP and ZLIB).
 */

export class DecompressionLimitError extends Error {
  constructor(public readonly limit: number, message?: string) {
    super(message || `This message would expand to more than ${Math.round(limit / 1048576)} MB when opened, so Hermes refused to open it.`);
    this.name = 'DecompressionLimitError';
  }
}

// RFC 1951 tables: length codes 257–285 and distance codes 0–29.
const LENGTH_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LENGTH_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CODE_LENGTH_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
const MAX_BITS = 15;

interface Huffman { counts: Uint16Array; symbols: Uint16Array }

/** Canonical Huffman table from code lengths (as in zlib's puff.c). */
function buildHuffman(lengths: ArrayLike<number>, n: number): Huffman {
  const counts = new Uint16Array(MAX_BITS + 1);
  const symbols = new Uint16Array(n);
  for (let s = 0; s < n; s++) counts[lengths[s]]++;
  let left = 1;
  for (let len = 1; len <= MAX_BITS; len++) {
    left = (left << 1) - counts[len];
    if (left < 0) throw new Error('Invalid compressed data: over-subscribed code');
  }
  const offsets = new Uint16Array(MAX_BITS + 2);
  for (let len = 1; len < MAX_BITS; len++) offsets[len + 1] = offsets[len] + counts[len];
  for (let s = 0; s < n; s++) if (lengths[s] !== 0) symbols[offsets[lengths[s]]++] = s;
  return { counts, symbols };
}

const FIXED = (() => {
  const lit = new Uint8Array(288);
  for (let s = 0; s < 288; s++) lit[s] = s < 144 ? 8 : s < 256 ? 9 : s < 280 ? 7 : 8;
  return { litlen: buildHuffman(lit, 288), dist: buildHuffman(new Uint8Array(30).fill(5), 30) };
})();

/**
 * How many bytes a raw DEFLATE stream (RFC 1951) inflates to, without
 * inflating it. Returns as soon as the count passes `limit` (with a value
 * above it). Throws on data that is not valid DEFLATE.
 */
export function inflatedSize(data: Uint8Array, limit = Number.MAX_SAFE_INTEGER): number {
  let pos = 0;
  let bitBuf = 0;
  let bitCount = 0;
  let total = 0;

  const bits = (n: number): number => {
    while (bitCount < n) {
      if (pos >= data.length) throw new Error('Invalid compressed data: truncated');
      bitBuf |= data[pos++] << bitCount;
      bitCount += 8;
    }
    const value = bitBuf & ((1 << n) - 1);
    bitBuf >>>= n;
    bitCount -= n;
    return value;
  };

  const decode = (h: Huffman): number => {
    let code = 0, first = 0, index = 0;
    for (let len = 1; len <= MAX_BITS; len++) {
      code |= bits(1);
      const count = h.counts[len];
      if (code - count < first) return h.symbols[index + (code - first)];
      index += count;
      first = (first + count) << 1;
      code <<= 1;
    }
    throw new Error('Invalid compressed data: bad code');
  };

  const codes = (litlen: Huffman, dist: Huffman): boolean => {
    for (;;) {
      const symbol = decode(litlen);
      if (symbol < 256) total += 1;
      else if (symbol === 256) return false;
      else {
        const index = symbol - 257;
        if (index >= 29) throw new Error('Invalid compressed data: bad length code');
        total += LENGTH_BASE[index] + bits(LENGTH_EXTRA[index]);
        const distance = decode(dist);
        if (distance >= 30) throw new Error('Invalid compressed data: bad distance code');
        bits(DIST_EXTRA[distance]);
      }
      if (total > limit) return true;
    }
  };

  let last = 0;
  do {
    last = bits(1);
    const type = bits(2);
    if (type === 0) {
      // Stored: skip to the byte boundary, then LEN bytes of literal data.
      bitBuf >>>= bitCount & 7;
      bitCount -= bitCount & 7;
      const len = bits(16);
      const nlen = bits(16);
      if ((len ^ 0xffff) !== nlen) throw new Error('Invalid compressed data: stored length mismatch');
      let remaining = len;
      while (remaining > 0 && bitCount >= 8) { bitBuf >>>= 8; bitCount -= 8; remaining--; }
      if (pos + remaining > data.length) throw new Error('Invalid compressed data: truncated');
      pos += remaining;
      total += len;
      if (total > limit) return total;
    } else if (type === 1) {
      if (codes(FIXED.litlen, FIXED.dist)) return total;
    } else if (type === 2) {
      const nlen = bits(5) + 257;
      const ndist = bits(5) + 1;
      const ncode = bits(4) + 4;
      if (nlen > 286 || ndist > 30) throw new Error('Invalid compressed data: bad counts');
      const lengths = new Uint8Array(320);
      for (let i = 0; i < ncode; i++) lengths[CODE_LENGTH_ORDER[i]] = bits(3);
      const lencode = buildHuffman(lengths, 19);
      lengths.fill(0);
      let index = 0;
      while (index < nlen + ndist) {
        const symbol = decode(lencode);
        if (symbol < 16) { lengths[index++] = symbol; continue; }
        let repeat = 0;
        let value = 0;
        if (symbol === 16) {
          if (index === 0) throw new Error('Invalid compressed data: repeat with no length');
          value = lengths[index - 1];
          repeat = 3 + bits(2);
        } else if (symbol === 17) repeat = 3 + bits(3);
        else repeat = 11 + bits(7);
        if (index + repeat > nlen + ndist) throw new Error('Invalid compressed data: too many lengths');
        while (repeat--) lengths[index++] = value;
      }
      if (lengths[256] === 0) throw new Error('Invalid compressed data: no end-of-block code');
      const litlen = buildHuffman(lengths.subarray(0, nlen), nlen);
      const dist = buildHuffman(lengths.subarray(nlen, nlen + ndist), ndist);
      if (codes(litlen, dist)) return total;
    } else {
      throw new Error('Invalid compressed data: bad block type');
    }
  } while (!last);
  return total;
}

/** The DEFLATE stream inside a zlib (RFC 1950) wrapper. */
export function zlibPayload(data: Uint8Array): Uint8Array {
  if (data.length < 2) throw new Error('Invalid compressed data: truncated');
  const cmf = data[0];
  const flg = data[1];
  if ((cmf & 0x0f) !== 8 || ((cmf << 8) | flg) % 31 !== 0) throw new Error('Invalid compressed data: not zlib');
  // A preset dictionary has no place in OpenPGP.
  if (flg & 0x20) throw new Error('Invalid compressed data: preset dictionary');
  return data.subarray(2);
}

interface OpenPgpLike {
  enums: { compression: Record<string, number>; read(type: unknown, value: unknown): string };
  CompressedDataPacket?: { prototype: Record<string, unknown> };
}

const UNMEASURABLE = 'This message arrived in a form Hermes cannot measure before opening, so it was not opened.';

/**
 * The compressed bytes, whatever shape OpenPGP.js holds them in: a plain
 * array, or one of its internal streams (an array of chunks with a reader).
 * Read to the end here; the packet is then given the bytes themselves, which
 * its decompressor accepts as readily as a stream.
 */
async function compressedBytes(value: unknown, limit: number): Promise<Uint8Array> {
  if (value instanceof Uint8Array) return value;
  const reader = (value as { getReader?: () => { read(): Promise<{ done: boolean; value?: unknown }> } } | null)?.getReader?.();
  if (!reader) throw new DecompressionLimitError(limit, UNMEASURABLE);
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value: chunk } = await reader.read();
    if (done) break;
    if (!(chunk instanceof Uint8Array)) throw new DecompressionLimitError(limit, UNMEASURABLE);
    size += chunk.length;
    // More compressed bytes than the limit cannot inflate to less than it.
    if (size > limit) throw new DecompressionLimitError(limit);
    parts.push(chunk);
  }
  if (parts.length === 1) return parts[0];
  const out = new Uint8Array(size);
  let at = 0;
  for (const part of parts) { out.set(part, at); at += part.length; }
  return out;
}

/**
 * Make every compressed packet OpenPGP.js opens check its size first.
 * Installed once, on the library's own exported packet class.
 */
export function installDecompressionLimit(lib: OpenPgpLike, limit: number): void {
  const proto = lib.CompressedDataPacket?.prototype as (Record<string, unknown> & { decompress?: (...args: unknown[]) => Promise<unknown> }) | undefined;
  if (!proto || typeof proto.decompress !== 'function' || proto.__hermesLimit) return;
  const original = proto.decompress;
  proto.decompress = async function decompress(this: { algorithm: unknown; compressed: unknown }, ...args: unknown[]) {
    const name = lib.enums.read(lib.enums.compression, this.algorithm);
    if (name === 'zip' || name === 'zlib') {
      const bytes = await compressedBytes(this.compressed, limit);
      const payload = name === 'zlib' ? zlibPayload(bytes) : bytes;
      if (inflatedSize(payload, limit) > limit) throw new DecompressionLimitError(limit);
      this.compressed = bytes;
    } else if (name === 'bzip2') {
      throw new DecompressionLimitError(limit, 'This message uses BZip2 compression, which Hermes does not open on the phone because its size cannot be checked first.');
    }
    return original.apply(this, args);
  };
  proto.__hermesLimit = limit;
}
