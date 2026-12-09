import crypto from 'node:crypto';

/** Parses a 32-byte encryption key from 64-char hex or base64. Null when unset/empty. */
export function parseEncryptionKey(value: string | undefined | null): Buffer | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const buffer = /^[0-9a-fA-F]{64}$/.test(trimmed)
    ? Buffer.from(trimmed, 'hex')
    : Buffer.from(trimmed, 'base64');
  if (buffer.length !== 32) {
    throw new Error('Encryption key must decode to exactly 32 bytes (64 hex chars or base64)');
  }
  return buffer;
}

export function encryptBuffer(key: Buffer, plaintext: Buffer): Buffer {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([Buffer.from('IDB1'), iv, tag, ciphertext]);
}

export function decryptBuffer(key: Buffer, payload: Buffer): Buffer {
  if (payload.length < 32 || payload.subarray(0, 4).toString('utf8') !== 'IDB1') {
    throw new Error('Not an IncidentDeck encrypted backup (missing IDB1 header)');
  }
  const iv = payload.subarray(4, 16);
  const tag = payload.subarray(16, 32);
  const ciphertext = payload.subarray(32);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

export function encryptText(key: Buffer, plaintext: string): string {
  const encrypted = encryptBuffer(key, Buffer.from(plaintext, 'utf8'));
  const iv = encrypted.subarray(4, 16);
  const tag = encrypted.subarray(16, 32);
  const ciphertext = encrypted.subarray(32);
  return [iv, tag, ciphertext].map((part) => part.toString('base64')).join('.');
}

export function decryptText(key: Buffer, payload: string): string {
  const [ivB64, tagB64, dataB64] = payload.split('.');
  if (!ivB64 || !tagB64 || !dataB64) throw new Error('Malformed encrypted payload');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64')), decipher.final()]).toString('utf8');
}
