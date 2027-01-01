/**
 * AES-256-GCM encryption for saved platform login sessions (Phase 1.5).
 *
 * The key comes from CREDENTIALS_ENCRYPTION_KEY (base64, 32 bytes). On macOS,
 * when the variable is unset, it is read from the login Keychain item
 * "vitecamio-credentials-encryption-key". The key is never printed or logged.
 *
 * The platform name is bound as additional authenticated data, so a Turo
 * session file cannot be decrypted as a Getaround one (or tampered with).
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'crypto';
import { execFileSync } from 'child_process';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';

export type Platform = 'turo' | 'getaround';
export const PLATFORMS: readonly Platform[] = ['turo', 'getaround'];

const KEYCHAIN_SERVICE = 'vitecamio-credentials-encryption-key';
const FORMAT_VERSION = 1;

/** Plain Uint8Array view (this repo's @types/node Buffer does not type-check as one under TS 5.9). */
const u8 = (b: Buffer): Uint8Array => new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
const aad = (platform: Platform, v: number): Uint8Array => u8(Buffer.from(`vitecamio-session:${platform}:v${v}`));

export interface EncryptedSessionFile {
  v:        number;
  platform: Platform;
  savedAt:  string;
  iv:       string;
  tag:      string;
  ct:       string;
}

export function sessionDir(): string {
  return process.env.VITECAMIO_SESSION_DIR ?? path.join(os.homedir(), '.vitecamio', 'sessions');
}

export function sessionPath(platform: Platform): string {
  return path.join(sessionDir(), `${platform}.session.enc`);
}

export function metaPath(platform: Platform): string {
  return path.join(sessionDir(), `${platform}.meta.json`);
}

export function parsePlatform(value: string | undefined): Platform {
  if (value === 'turo' || value === 'getaround') return value;
  throw new Error(`--platform must be one of: ${PLATFORMS.join(', ')}`);
}

export function loadKey(): Buffer {
  let b64 = process.env.CREDENTIALS_ENCRYPTION_KEY?.trim();
  if (!b64 && process.platform === 'darwin') {
    try {
      b64 = execFileSync('security', ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-w'], {
        encoding: 'utf8',
        stdio:    ['ignore', 'pipe', 'ignore'],
      }).trim();
    } catch {
      b64 = undefined;
    }
  }
  if (!b64) {
    throw new Error(
      `No encryption key: set CREDENTIALS_ENCRYPTION_KEY or create the Keychain item "${KEYCHAIN_SERVICE}".`,
    );
  }
  const key = Buffer.from(b64, 'base64');
  if (key.length !== 32) {
    throw new Error('CREDENTIALS_ENCRYPTION_KEY must be 32 bytes, base64-encoded.');
  }
  return key;
}

export function encryptSession(platform: Platform, plaintext: string, key: Buffer): EncryptedSessionFile {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', u8(key), u8(iv));
  cipher.setAAD(aad(platform, FORMAT_VERSION));
  const ct = Buffer.concat([u8(cipher.update(plaintext, 'utf8')), u8(cipher.final())]);
  return {
    v:        FORMAT_VERSION,
    platform,
    savedAt:  new Date().toISOString(),
    iv:       iv.toString('base64'),
    tag:      cipher.getAuthTag().toString('base64'),
    ct:       ct.toString('base64'),
  };
}

export function decryptSession(file: EncryptedSessionFile, expected: Platform, key: Buffer): string {
  if (file.v !== FORMAT_VERSION) throw new Error(`Unsupported session file version ${file.v}`);
  if (file.platform !== expected) throw new Error(`Session file is for ${file.platform}, not ${expected}`);
  const decipher = createDecipheriv('aes-256-gcm', u8(key), u8(Buffer.from(file.iv, 'base64')));
  decipher.setAAD(aad(expected, file.v));
  decipher.setAuthTag(u8(Buffer.from(file.tag, 'base64')));
  return Buffer.concat([
    u8(decipher.update(u8(Buffer.from(file.ct, 'base64')))),
    u8(decipher.final()),
  ]).toString('utf8');
}

/** Writes a file readable only by the current user, in a directory only they can enter. */
export async function writePrivateFile(filePath: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  await fs.chmod(path.dirname(filePath), 0o700);
  const tmp = `${filePath}.${process.pid}.tmp`;
  await fs.writeFile(tmp, content, { mode: 0o600 });
  await fs.rename(tmp, filePath);
  await fs.chmod(filePath, 0o600);
}

export async function readEncryptedSession(platform: Platform): Promise<EncryptedSessionFile> {
  return JSON.parse(await fs.readFile(sessionPath(platform), 'utf8')) as EncryptedSessionFile;
}
