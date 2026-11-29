/// <reference types="jest" />
import * as openpgp from 'openpgp';
import { inflatedSize, zlibPayload, installDecompressionLimit, DecompressionLimitError } from '../src/inflateLimit';
import { MAX_INFLATED_BYTES } from '../src/devicePgp';

// Node built-ins, typed loosely: the app's tsconfig has no Node types.
const zlib = jest.requireActual('zlib') as any;
const cryptoNode = jest.requireActual('crypto') as any;

jest.setTimeout(60000);

const bytes = (text: string) => new TextEncoder().encode(text);
const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) { out.set(part, at); at += part.length; }
  return out;
};
const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((value, i) => value === b[i]);

function samples(): Uint8Array[] {
  const text = bytes('The quick brown fox jumps over the lazy dog. 敏捷的棕色狐狸跳过了懒狗。\n'.repeat(400));
  return [
    new Uint8Array(0),
    bytes('a'),
    text,
    new Uint8Array(cryptoNode.randomBytes(70000)), // incompressible: stored blocks at most levels
    new Uint8Array(300000),                         // long runs: maximum-length back-references
    concat(new Uint8Array(cryptoNode.randomBytes(5000)), new Uint8Array(9000).fill(7), text.subarray(0, 3000)),
  ];
}

test('the counted size matches what zlib actually inflates, for every block type', () => {
  for (const input of samples()) {
    for (const level of [0, 1, 6, 9]) {
      const raw = zlib.deflateRawSync(input, { level });
      expect(inflatedSize(raw)).toBe(zlib.inflateRawSync(raw).length);
      const wrapped = zlib.deflateSync(input, { level });
      expect(inflatedSize(zlibPayload(wrapped))).toBe(input.length);
    }
    // Fixed Huffman codes only (zlib picks them for short inputs).
    const fixed = zlib.deflateRawSync(input, { strategy: zlib.constants.Z_FIXED });
    expect(inflatedSize(fixed)).toBe(input.length);
  }
});

test('measuring stops early once the limit is passed', () => {
  const bomb = zlib.deflateRawSync(new Uint8Array(40 * 1024 * 1024), { level: 9 });
  expect(bomb.length).toBeLessThan(60 * 1024);
  const started = Date.now();
  expect(inflatedSize(bomb, 1024 * 1024)).toBeGreaterThan(1024 * 1024);
  expect(Date.now() - started).toBeLessThan(2000);
});

test('data that is not DEFLATE is refused rather than measured as small', () => {
  expect(() => inflatedSize(new Uint8Array([0xff, 0xff, 0xff, 0xff]))).toThrow(/Invalid compressed data/);
  expect(() => inflatedSize(zlib.deflateRawSync(bytes('hello world')).subarray(0, 3))).toThrow(/truncated/);
  expect(() => zlibPayload(new Uint8Array([0x12, 0x34, 0x56]))).toThrow(/not zlib/);
});

describe('OpenPGP messages on the phone', () => {
  let keys: { privateKey: openpgp.PrivateKey; publicKey: openpgp.PublicKey };
  beforeAll(async () => {
    keys = await openpgp.generateKey({ type: 'ecc', curve: 'curve25519', userIDs: [{ email: 'me@example.org' }], format: 'object' });
  });

  async function encrypted(bytes: Uint8Array, algorithm: 'zip' | 'zlib') {
    return openpgp.encrypt({
      message: await openpgp.createMessage({ binary: bytes }),
      encryptionKeys: keys.publicKey,
      config: { preferredCompressionAlgorithm: openpgp.enums.compression[algorithm] },
    });
  }

  async function open(armored: string) {
    const result = await openpgp.decrypt({ message: await openpgp.readMessage({ armoredMessage: armored as string }), decryptionKeys: keys.privateKey, format: 'binary' });
    return result.data as Uint8Array;
  }

  test('an ordinary compressed message still opens, both ZIP and ZLIB', async () => {
    const body = new TextEncoder().encode('Meet at noon. '.repeat(2000));
    for (const algorithm of ['zip', 'zlib'] as const) {
      expect(sameBytes(await open(await encrypted(body, algorithm) as string), body)).toBe(true);
    }
  });

  test('a compression bomb is refused before it is inflated', async () => {
    // ~70 MB of zeros, which compresses to well under 100 KB.
    const armored = await encrypted(new Uint8Array(MAX_INFLATED_BYTES + 6 * 1024 * 1024), 'zlib') as string;
    expect(armored.length).toBeLessThan(200 * 1024);
    await expect(open(armored)).rejects.toThrow(/refused to open/);
  });

  test('BZip2, which cannot be measured first, is refused', async () => {
    const packet = new (openpgp as any).CompressedDataPacket();
    packet.algorithm = openpgp.enums.compression.bzip2;
    packet.compressed = new Uint8Array([0x42, 0x5a, 0x68]);
    await expect(packet.decompress()).rejects.toBeInstanceOf(DecompressionLimitError);
  });

  test('installing twice does not wrap twice', () => {
    const proto = (openpgp as any).CompressedDataPacket.prototype;
    const before = proto.decompress;
    installDecompressionLimit(openpgp as any, 1);
    expect(proto.decompress).toBe(before);
  });
});
