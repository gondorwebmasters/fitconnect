/**
 * Registra una aplicación cliente OIDC (p. ej. Fitkal). Uso:
 *   npx tsx src/scripts/create-oauth-client.ts \
 *     --name "Fitkal App" --redirect https://fitkal.app/callback \
 *     [--redirect otra-uri] [--public] [--first-party]
 * Muestra el client_id y el client_secret UNA sola vez (se guarda cifrado).
 */
import crypto from 'node:crypto';

import { MikroORM } from '@mikro-orm/core';

import { OauthClient } from '../entities/OauthClient';
import config from '../mikro-orm.config';
import { encryptSecret } from '../oidc/secret-crypto';

function parseArgs(argv: string[]) {
  const redirects: string[] = [];
  let name = '';
  let isPublic = false;
  let firstParty = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--name') name = argv[++i];
    else if (argv[i] === '--redirect') redirects.push(argv[++i]);
    else if (argv[i] === '--public') isPublic = true;
    else if (argv[i] === '--first-party') firstParty = true;
  }
  return { name, redirects, isPublic, firstParty };
}

async function run() {
  const { name, redirects, isPublic, firstParty } = parseArgs(
    process.argv.slice(2)
  );
  if (!name || redirects.length === 0) {
    console.error('Uso: --name "<app>" --redirect <uri> [--public] [--first-party]');
    process.exit(1);
  }

  const orm = await MikroORM.init(config);
  try {
    const em = orm.em.fork();
    const secret = isPublic ? null : crypto.randomBytes(32).toString('base64url');

    const client = em.create(OauthClient, {
      clientId: crypto.randomBytes(16).toString('hex'),
      clientName: name,
      clientSecretEncrypted: secret ? encryptSecret(secret) : null,
      redirectUris: redirects,
      postLogoutRedirectUris: [],
      grantTypes: ['authorization_code', 'refresh_token'],
      scope: 'openid profile email offline_access',
      tokenEndpointAuthMethod: isPublic ? 'none' : 'client_secret_basic',
      isFirstParty: firstParty,
      isActive: true,
    });
    await em.flush();

    console.log(`client_id:     ${client.clientId}`);
    if (secret) console.log(`client_secret: ${secret}  (no se volverá a mostrar)`);
  } finally {
    await orm.close();
  }
}

run().catch(err => {
  console.error(err);
  process.exit(1);
});
