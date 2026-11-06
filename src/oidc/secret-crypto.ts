import crypto from 'node:crypto';

const ALGORITHM = 'aes-256-gcm';

function getKey(): Buffer {
  const raw = process.env.OIDC_SECRETS_KEY;
  if (!raw) {
    throw new Error('OIDC_SECRETS_KEY is not defined in environment variables');
  }
  // Se deriva a 32 bytes para aceptar cualquier cadena larga y aleatoria.
  return crypto.createHash('sha256').update(raw).digest();
}

/** Cifra un secreto de cliente → `iv.tag.datos` (base64url). */
export function encryptSecret(plain: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGORITHM, getKey(), iv);
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), data]
    .map(b => b.toString('base64url'))
    .join('.');
}

export function decryptSecret(encrypted: string): string {
  const [iv, tag, data] = encrypted
    .split('.')
    .map(part => Buffer.from(part, 'base64url'));
  const decipher = crypto.createDecipheriv(ALGORITHM, getKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString(
    'utf8'
  );
}
