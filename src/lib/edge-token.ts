import {
  CS64_ADJUSTMENT0,
  CS64_ADJUSTMENT1,
  CS64_COEFFICIENTS,
  CS64_FACTOR,
  SHA256_ADJUSTMENT,
  SHA256_INITIAL,
  SHA256_ROUND_CONSTANTS,
  SHA256_SCHEDULE,
  SHA256_SIGMA0_ADJUSTMENT,
  SHA256_SIGMA1_ADJUSTMENT,
  SHA256_STATE,
} from "@/lib/edge-token-constants";

/**
 * Request token for the Microsoft neural read-aloud voices (v2 scheme).
 * This is a line-for-line port of the open-source edge-tts reference
 * (drm.py). It is validated against reference outputs in the test suite run
 * during development; BigInt keeps every 32-bit operation exact.
 */
export const TRUSTED_CLIENT_TOKEN = "6A5AA1D4EAFF4E9FB37E23D68491D6F4";
export const CHROMIUM_FULL_VERSION = "143.0.3650.75";
export const CHROMIUM_MAJOR_VERSION = CHROMIUM_FULL_VERSION.split(".")[0];
export const SEC_MS_GEC_VERSION = `2-${CHROMIUM_FULL_VERSION}`;

const MASK = 0xffffffffn;
const MOD = 0x100000000n;
const WIN_EPOCH = 11644473600;

const u32 = (value: bigint): bigint => ((value % MOD) + MOD) % MOD;

function rol16(value: bigint): bigint {
  const v = value & MASK;
  return ((v << 16n) | (v >> 16n)) & MASK;
}

function sigma0(value: bigint): bigint {
  return ((value >> 7n) ^ (value << 25n) ^ (value >> 18n) ^ (value << 14n) ^ (value >> 3n)) & MASK;
}

function sigma1(value: bigint): bigint {
  return ((value >> 17n) ^ (value << 15n) ^ (value >> 19n) ^ (value << 13n) ^ (value >> 10n)) & MASK;
}

function rotr(value: bigint, bits: bigint): bigint {
  return ((value >> bits) | (value << (32n - bits))) & MASK;
}

const BLOCK_CONSTANTS: bigint[] = SHA256_ROUND_CONSTANTS.map((value, index) => (index === 14 ? SHA256_ADJUSTMENT : value));

function sha256Rounds(state: readonly bigint[], words: readonly bigint[], firstRound = 0): bigint[] {
  let [a, b, c, d, e, f, g, h] = state;
  const constants = firstRound === 14 ? BLOCK_CONSTANTS : SHA256_ROUND_CONSTANTS;
  for (let index = firstRound; index < 64; index += 1) {
    const t1 = u32(h + (rotr(e, 6n) ^ rotr(e, 11n) ^ rotr(e, 25n)) + (g ^ (e & (f ^ g))) + constants[index] + words[index]);
    const t2 = u32((rotr(a, 2n) ^ rotr(a, 13n) ^ rotr(a, 22n)) + ((a & b) | (c & (a | b))));
    h = g;
    g = f;
    f = e;
    e = u32(d + t1);
    d = c;
    c = b;
    b = a;
    a = u32(t1 + t2);
  }
  return [a, b, c, d, e, f, g, h];
}

function expandSchedule(words: bigint[], firstWord = 16): void {
  for (let index = firstWord; index < 64; index += 1) {
    words.push(u32(sigma1(words[index - 2]) + words[index - 7] + sigma0(words[index - 15]) + words[index - 16]));
  }
}

function beInt(bytes: Buffer): bigint {
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);
  return value;
}

function sha256Init(data: Buffer): bigint[] {
  const words: bigint[] = new Array<bigint>(14).fill(0n);
  words.push(beInt(data.subarray(0, 3)));
  words.push(beInt(data.subarray(3, 7)));
  for (let index = 16; index < 30; index += 1) {
    let value = SHA256_SCHEDULE[index - 16];
    if (index - 2 >= 14) {
      value += index === 16 ? sigma1(words[index - 2]) ^ SHA256_SIGMA1_ADJUSTMENT : sigma1(words[index - 2]);
    }
    if (index - 7 >= 14) value += words[index - 7];
    if (index - 15 >= 14) {
      value += index === 29 ? sigma0(words[index - 15]) ^ SHA256_SIGMA0_ADJUSTMENT : sigma0(words[index - 15]);
    }
    words.push(u32(value));
  }
  words.push(u32(sigma1(words[28]) + words[23] + sigma0(words[15]) + words[14] + SHA256_ADJUSTMENT - SHA256_ROUND_CONSTANTS[14]));
  expandSchedule(words, 31);
  const working = sha256Rounds(SHA256_STATE, words, 14);
  return SHA256_INITIAL.map((value, index) => u32(value + working[index]));
}

function sha256Digest(data: Buffer): Buffer {
  if (data.length < 7) throw new Error("Token salt must contain at least seven bytes");
  const length = 57 + data.length;
  const zeroCount = (((55 - length) % 64) + 64) % 64;
  const lengthBytes = Buffer.alloc(8);
  lengthBytes.writeBigUInt64BE(BigInt(length) * 8n);
  const padded = Buffer.concat([data.subarray(7), Buffer.from([0x80]), Buffer.alloc(zeroCount), lengthBytes]);
  let state = sha256Init(data.subarray(0, 7));
  for (let offset = 0; offset < padded.length; offset += 64) {
    const words: bigint[] = [];
    for (let i = 0; i < 16; i += 1) words.push(BigInt(padded.readUInt32BE(offset + i * 4)));
    expandSchedule(words);
    const working = sha256Rounds(state, words);
    state = state.map((value, index) => u32(value + working[index]));
  }
  const out = Buffer.alloc(32);
  state.forEach((value, index) => out.writeUInt32BE(Number(value), index * 4));
  return out;
}

function wordsLe4Even(data: Buffer): bigint[] {
  const padding = (4 - (data.length % 4)) % 4;
  const padded = Buffer.concat([data, Buffer.alloc(padding)]);
  const words: bigint[] = [];
  for (let offset = 0; offset < padded.length; offset += 4) words.push(BigInt(padded.readUInt32LE(offset)));
  if (words.length % 2) words.push(0n);
  return words;
}

function cs64Digest(data: Buffer, digest: Buffer): [bigint, bigint] {
  const keyA = BigInt(digest.readUInt32LE(0)) | 1n;
  const keyB = BigInt(digest.readUInt32LE(4)) | 1n;
  const factors = [u32(keyA * CS64_FACTOR), u32(keyB * CS64_FACTOR)];
  const terms: bigint[] = CS64_COEFFICIENTS.map(([coefficient], index) => u32(coefficient * factors[index % 2]));
  const offsets: bigint[] = CS64_COEFFICIENTS.map(([, offset]) => offset);

  wordsLe4Even(Buffer.concat([Buffer.from([0]), data])).forEach((word, index) => {
    let term = word * (index % 2 === 0 ? keyA : keyB);
    let offset = rol16(word) * (index % 2 === 0 ? 0xef0569fbn : 0xc31713dbn);
    if (index === 0) {
      term += CS64_ADJUSTMENT0 * factors[0];
      offset += CS64_ADJUSTMENT1;
    }
    terms.push(u32(term));
    offsets.push(u32(offset));
  });

  let swapAcc = 0n;
  let swapLast = 0n;
  let state = 0n;
  let acc = 0n;
  for (let index = 0; index < terms.length; index += 2) {
    const x = terms[index];
    const y = terms[index + 1];
    let t = rol16(u32(offsets[index] + x));
    let q = u32(t * 0x76f50f34n);
    swapAcc += u32(rol16(q) * 0xc3efea97n + q);
    t = rol16(u32(offsets[index + 1] + y));
    q = u32(t * 0x1881ce3cn);
    swapLast = u32(rol16(q) * 0x35bd1ec9n + q);
    swapAcc = u32(swapAcc + swapLast);

    state = u32(state * keyA + x);
    state = u32(rol16(state) * 0xcf98b111n);
    state = u32(rol16(state) * 0x87085b9fn);
    state = u32(rol16(state) * 0x12ceb96dn);
    state = u32(rol16(state) * 0x257e1d83n);
    acc += state;
    t = u32(state * keyB + y);
    t = u32(rol16(t) * 0xa27416f5n);
    t = u32(rol16(t) * 0xd38396ffn);
    state = u32(rol16(u32(rol16(t) * 0x7c932b89n)) * 0xbfa49f69n);
    acc = u32(acc + state);
  }
  return [swapLast ^ state, swapAcc ^ acc];
}

let cached: { bucket: number; token: string } | null = null;

/** Token for a given Unix time (seconds). Deterministic per 5-minute bucket. */
export function generateSecMsGec(unixSeconds: number = Date.now() / 1000): string {
  const windowsSeconds = Math.floor(unixSeconds + WIN_EPOCH);
  const bucket = windowsSeconds - (windowsSeconds % 300);
  if (cached && cached.bucket === bucket) return cached.token;
  const ticks = BigInt(bucket) * 10_000_000n;
  const data = Buffer.from(`${ticks.toString()}${TRUSTED_CLIENT_TOKEN}`, "ascii");
  const digest = sha256Digest(data);
  const [low, high] = cs64Digest(data, digest);
  const cs64 = Buffer.alloc(8);
  cs64.writeUInt32LE(Number(low), 0);
  cs64.writeUInt32LE(Number(high), 4);
  const token = `${cs64.toString("hex").toUpperCase()}-${digest.toString("hex").toUpperCase()}`;
  cached = { bucket, token };
  return token;
}
