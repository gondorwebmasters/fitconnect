/**
 * Genera el JWKS de firma del IdP. Uso:
 *   npx tsx src/scripts/generate-oidc-jwks.ts
 * Copia la salida (una línea) a `OIDC_JWKS` en el entorno. Es una clave
 * PRIVADA: no se commitea. Rotar = añadir una clave nueva al principio del
 * array y conservar la anterior hasta que caduquen los tokens firmados con ella.
 */
import crypto from 'node:crypto';

const { privateKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
});

const jwk = {
  ...privateKey.export({ format: 'jwk' }),
  use: 'sig',
  alg: 'RS256',
  kid: crypto.randomBytes(8).toString('hex'),
};

console.log(JSON.stringify({ keys: [jwk] }));
