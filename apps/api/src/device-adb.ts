import { constants, createPrivateKey, createPublicKey, generateKeyPairSync, privateEncrypt } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import type { Duplex } from 'node:stream';
import { dbPool } from './db.js';
import { dialSocks } from './device-ssh.js';

const CMD_AUTH = 0x48545541;
const CMD_CNXN = 0x4e584e43;
const CMD_OPEN = 0x4e45504f;
const CMD_OKAY = 0x59414b4f;
const CMD_CLSE = 0x45534c43;
const CMD_WRTE = 0x45545257;

const ADB_VERSION = 0x01000000;
const ADB_MAXDATA = 1024 * 1024;
const AUTH_TOKEN = 1;
const AUTH_SIGNATURE = 2;
const AUTH_RSAPUBLICKEY = 3;
const KEY_PATH = '/tmp/monitor-adbkey.pem';
const SHA1_ASN1_PREFIX = Buffer.from('3021300906052b0e03021a05000414', 'hex');

export class AdbError extends Error {
  constructor(
    message: string,
    readonly fix = 'enable Wireless debugging / `adb tcpip 5555` on the phone and ensure Tailscale is connected.',
  ) {
    super(message);
  }
}

let cachedPem: string | null = null;
let pemPromise: Promise<string> | null = null;

async function getPrivateKeyPem(): Promise<string> {
  if (cachedPem) return cachedPem;
  if (pemPromise) return pemPromise;
  pemPromise = (async () => {
    const envKey = process.env['ADB_PRIVATE_KEY']?.trim();
    if (envKey && envKey.includes('BEGIN ')) {
      cachedPem = envKey.replace(/\\n/g, '\n');
      return cachedPem;
    }
    if (process.env['DATABASE_URL']?.trim()) {
      try {
        const pool = dbPool();
        await pool.query('CREATE TABLE IF NOT EXISTS monitor_adb_key (id text PRIMARY KEY, pem text NOT NULL)');
        const r = await pool.query<{ pem: string }>("SELECT pem FROM monitor_adb_key WHERE id = 'default'");
        if (r.rows[0]?.pem) {
          cachedPem = r.rows[0].pem;
          return cachedPem;
        }
      } catch {
        // fall through to generate/save
      }
    }
    let privateKey: string;
    if (existsSync(KEY_PATH)) {
      privateKey = readFileSync(KEY_PATH, 'utf8');
    } else {
      privateKey = generateKeyPairSync('rsa', {
        modulusLength: 2048,
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
        publicKeyEncoding: { type: 'spki', format: 'pem' },
      }).privateKey;
      try {
        writeFileSync(KEY_PATH, privateKey, { mode: 0o600 });
      } catch {
        // non-fatal on read-only fs
      }
    }
    if (process.env['DATABASE_URL']?.trim()) {
      try {
        const pool = dbPool();
        await pool.query(
          "INSERT INTO monitor_adb_key (id, pem) VALUES ('default', $1) ON CONFLICT (id) DO NOTHING",
          [privateKey],
        );
        const r = await pool.query<{ pem: string }>("SELECT pem FROM monitor_adb_key WHERE id = 'default'");
        if (r.rows[0]?.pem) privateKey = r.rows[0].pem;
      } catch {
        // non-fatal if db unavailable
      }
    }
    cachedPem = privateKey;
    return privateKey;
  })();
  return pemPromise;
}

/** Build Android's 524-byte RSAPublicKey struct for AUTH_RSAPUBLICKEY, base64 + " jarvis@monitor\0". */
function formatAdbPublicKey(pem: string): Buffer {
  const pub = createPublicKey(createPrivateKey(pem));
  const jwk = pub.export({ format: 'jwk' }) as { n: string; e: string };
  const nBytes = Buffer.from(jwk.n, 'base64url'); // 256 bytes big-endian
  const eVal = Buffer.from(jwk.e, 'base64url').readUIntBE(0, Buffer.from(jwk.e, 'base64url').length);

  // RSAPublicKey struct: uint32 len(64), uint32 n0inv, uint32[64] n_le, uint32[64] rr_le, uint32 exponent
  const buf = Buffer.alloc(524);
  const words = 64;
  buf.writeUInt32LE(words, 0);

  const nBig = BigInt('0x' + nBytes.toString('hex'));
  const base = 1n << 32n;
  // n0inv = (-n^-1) mod 2^32
  let a = nBig % base;
  let inv = 1n;
  for (let i = 0; i < 32; i++) {
    inv = (inv * (2n - ((a * inv) % base))) % base;
    if (inv < 0n) inv += base;
  }
  const n0inv = (base - inv) % base;
  buf.writeUInt32LE(Number(n0inv), 4);

  // n in little-endian 32-bit words
  for (let i = 0; i < words; i++) {
    const word = Number((nBig >> BigInt(i * 32)) & 0xffffffffn);
    buf.writeUInt32LE(word, 8 + i * 4);
  }
  // rr = (2^2048)^2 mod n
  const r2 = (1n << 4096n) % nBig;
  for (let i = 0; i < words; i++) {
    const word = Number((r2 >> BigInt(i * 32)) & 0xffffffffn);
    buf.writeUInt32LE(word, 8 + 256 + i * 4);
  }
  buf.writeUInt32LE(eVal, 520);

  return Buffer.from(`${buf.toString('base64')} jarvis@monitor\0`, 'utf8');
}

function buildPacket(cmd: number, arg0: number, arg1: number, data?: Buffer): Buffer {
  const payload = data ?? Buffer.alloc(0);
  const hdr = Buffer.alloc(24);
  hdr.writeUInt32LE(cmd >>> 0, 0);
  hdr.writeUInt32LE(arg0 >>> 0, 4);
  hdr.writeUInt32LE(arg1 >>> 0, 8);
  hdr.writeUInt32LE(payload.length >>> 0, 12);
  let sum = 0;
  for (let i = 0; i < payload.length; i++) sum = (sum + payload[i]!) >>> 0;
  hdr.writeUInt32LE(sum, 16);
  hdr.writeUInt32LE((cmd ^ 0xffffffff) >>> 0, 20);
  return payload.length > 0 ? Buffer.concat([hdr, payload]) : hdr;
}

async function execAdbService(host: string, port: number, service: string, timeoutMs = 20_000): Promise<Buffer> {
  let sock: Duplex;
  try {
    sock = await dialSocks({ host, port });
  } catch (e) {
    throw new AdbError(
      `cannot reach ${host}:${port} over Tailnet (${e instanceof Error ? e.message : String(e)})`,
      'make sure Tailscale is connected on the phone and Wireless ADB (`adb tcpip 5555`) is enabled.',
    );
  }

  const pem = await getPrivateKeyPem();
  return new Promise<Buffer>((resolve, reject) => {
    let settled = false;
    let buf = Buffer.alloc(0);
    let sentSig = false;
    let opened = false;
    let remoteId = 0;
    const localId = 1;
    const chunks: Buffer[] = [];

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      sock.destroy();
      reject(new AdbError(`ADB ${service} on ${host}:${port} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      reject(err);
    };

    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      resolve(Buffer.concat(chunks));
    };

    sock.on('error', (e) => fail(new AdbError(`ADB socket error on ${host}:${port}: ${e.message}`)));
    sock.on('close', () => {
      if (!settled) {
        if (chunks.length > 0) done();
        else fail(new AdbError(`ADB connection to ${host}:${port} closed before completing`));
      }
    });

    sock.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 24) {
        const cmd = buf.readUInt32LE(0);
        const arg0 = buf.readUInt32LE(4);
        const arg1 = buf.readUInt32LE(8);
        const len = buf.readUInt32LE(12);
        if (buf.length < 24 + len) break;
        const data = buf.subarray(24, 24 + len);
        buf = buf.subarray(24 + len);

        if (cmd === CMD_AUTH && arg0 === AUTH_TOKEN) {
          if (!sentSig) {
            sentSig = true;
            // Android adbd sends a 20-byte pre-hashed SHA-1 token; sign with PKCS#1 v1.5 + ASN.1 prefix (no double hash).
            const sig = privateEncrypt(
              { key: pem, padding: constants.RSA_PKCS1_PADDING },
              Buffer.concat([SHA1_ASN1_PREFIX, data]),
            );
            sock.write(buildPacket(CMD_AUTH, AUTH_SIGNATURE, 0, sig));
          } else {
            sock.write(buildPacket(CMD_AUTH, AUTH_RSAPUBLICKEY, 0, formatAdbPublicKey(pem)));
          }
        } else if (cmd === CMD_CNXN) {
          if (!opened) {
            opened = true;
            sock.write(buildPacket(CMD_OPEN, localId, 0, Buffer.from(`${service}\0`, 'utf8')));
          }
        } else if (cmd === CMD_OKAY) {
          if (arg1 === localId) remoteId = arg0;
        } else if (cmd === CMD_WRTE) {
          if (arg1 === localId) {
            chunks.push(Buffer.from(data));
            sock.write(buildPacket(CMD_OKAY, localId, remoteId || arg0));
          }
        } else if (cmd === CMD_CLSE) {
          if (arg1 === localId) {
            done();
            return;
          }
        }
      }
    });

    sock.write(buildPacket(CMD_CNXN, ADB_VERSION, ADB_MAXDATA, Buffer.from('host::jarvis-cloud\0', 'utf8')));
  });
}

export async function captureTailnetAdbScreen(host: string, port = 5555): Promise<Buffer> {
  const png = await execAdbService(host, port, 'exec:screencap -p', 45_000);
  if (png.length < 100 || png[0] !== 0x89 || png[1] !== 0x50) {
    throw new AdbError(`screencap on ${host}:${port} did not return a valid PNG`);
  }
  return png;
}

export async function runTailnetAdbShell(host: string, command: string, port = 5555): Promise<string> {
  const out = await execAdbService(host, port, `shell:${command}`, 15_000);
  return out.toString('utf8');
}

const screenSizeCache = new Map<string, { width: number; height: number }>();

export async function getTailnetAdbScreenSize(
  host: string,
  port = 5555,
): Promise<{ width: number; height: number }> {
  const key = `${host}:${port}`;
  const cached = screenSizeCache.get(key);
  if (cached) return cached;
  const out = await runTailnetAdbShell(host, 'wm size', port);
  const m = /(\d+)x(\d+)/.exec(out);
  if (!m) {
    throw new AdbError(`could not parse screen size from wm size on ${key}: ${out.trim()}`);
  }
  const size = { width: Number.parseInt(m[1]!, 10), height: Number.parseInt(m[2]!, 10) };
  screenSizeCache.set(key, size);
  return size;
}

export function streamTailnetAdbH264(
  host: string,
  port: number,
  sizeArg: string | null,
  onChunk: (chunk: Buffer) => void,
  onEnd: (err?: Error) => void,
): () => void {
  let stopped = false;
  let sock: Duplex | null = null;
  const cmd = sizeArg
    ? `exec:screenrecord --output-format=h264 --size ${sizeArg} --bit-rate 400000 --time-limit 180 -`
    : 'exec:screenrecord --output-format=h264 --bit-rate 400000 --time-limit 180 -';

  const finish = (err?: Error) => {
    if (stopped) return;
    stopped = true;
    try {
      sock?.destroy();
    } catch {
      // ignore
    }
    onEnd(err);
  };

  void Promise.all([getPrivateKeyPem(), dialSocks({ host, port })])
    .then(([pem, s]) => {
      if (stopped) {
        s.destroy();
        return;
      }
      sock = s;
      let buf = Buffer.alloc(0);
      let sentSig = false;
      let opened = false;
      let remoteId = 0;
      const localId = 1;

      s.on('error', (e) => finish(new AdbError(`ADB stream socket error on ${host}:${port}: ${e.message}`)));
      s.on('close', () => finish());

      s.on('data', (chunk: Buffer) => {
        if (stopped) return;
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 24) {
          const cmdId = buf.readUInt32LE(0);
          const arg0 = buf.readUInt32LE(4);
          const arg1 = buf.readUInt32LE(8);
          const len = buf.readUInt32LE(12);
          if (buf.length < 24 + len) break;
          const data = buf.subarray(24, 24 + len);
          buf = buf.subarray(24 + len);

          if (cmdId === CMD_AUTH && arg0 === AUTH_TOKEN) {
            if (!sentSig) {
              sentSig = true;
              const sig = privateEncrypt(
                { key: pem, padding: constants.RSA_PKCS1_PADDING },
                Buffer.concat([SHA1_ASN1_PREFIX, data]),
              );
              s.write(buildPacket(CMD_AUTH, AUTH_SIGNATURE, 0, sig));
            } else {
              s.write(buildPacket(CMD_AUTH, AUTH_RSAPUBLICKEY, 0, formatAdbPublicKey(pem)));
            }
          } else if (cmdId === CMD_CNXN) {
            if (!opened) {
              opened = true;
              s.write(buildPacket(CMD_OPEN, localId, 0, Buffer.from(`${cmd}\0`, 'utf8')));
            }
          } else if (cmdId === CMD_OKAY) {
            if (arg1 === localId) remoteId = arg0;
          } else if (cmdId === CMD_WRTE) {
            if (arg1 === localId) {
              if (data.length > 0) onChunk(Buffer.from(data));
              s.write(buildPacket(CMD_OKAY, localId, remoteId || arg0));
            }
          } else if (cmdId === CMD_CLSE) {
            if (arg1 === localId) {
              finish();
              return;
            }
          }
        }
      });

      s.write(buildPacket(CMD_CNXN, ADB_VERSION, ADB_MAXDATA, Buffer.from('host::jarvis-cloud\0', 'utf8')));
    })
    .catch((e) => {
      finish(
        new AdbError(
          `cannot reach ${host}:${port} over Tailnet (${e instanceof Error ? e.message : String(e)})`,
          'make sure Tailscale is connected on the phone and Wireless ADB (`adb tcpip 5555`) is enabled.',
        ),
      );
    });

  return () => {
    if (stopped) return;
    stopped = true;
    try {
      sock?.destroy();
    } catch {
      // ignore
    }
  };
}
