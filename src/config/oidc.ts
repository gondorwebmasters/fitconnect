import crypto from 'node:crypto';

import { MikroORM } from '@mikro-orm/core';

import { User } from '../entities/User';
import { createOidcAdapter } from '../oidc/adapter';

/**
 * `oidc-provider` 9 es ESM-only y este proyecto compila a CommonJS, así que se
 * carga con `import()` dinámico (TS lo conserva con `module: NodeNext`).
 */
export type OidcProvider = any;

export const OIDC_MOUNT_PATH = '/oidc';

const PRODUCTION = process.env.NODE_ENV === 'production';

/** Issuer público del IdP, con el path de montaje (`https://api…/oidc`). */
export function getOidcIssuer(): string {
  const issuer = process.env.OIDC_ISSUER;
  if (!issuer) {
    if (PRODUCTION) throw new Error('OIDC_ISSUER is not defined');
    return `http://localhost:${process.env.PORT ?? 4000}${OIDC_MOUNT_PATH}`;
  }
  return issuer.replace(/\/$/, '');
}

/**
 * JWKS de firma (`OIDC_JWKS`: JSON `{ keys: [...] }` con claves privadas).
 * Se genera con `yarn ts-node src/scripts/generate-oidc-jwks.ts`.
 *
 * No se regenera en cada arranque: invalidaría todos los tokens emitidos. Solo
 * en desarrollo, sin `OIDC_JWKS`, se usa una clave efímera.
 */
async function loadJwks(): Promise<{ keys: Record<string, unknown>[] }> {
  if (process.env.OIDC_JWKS) return JSON.parse(process.env.OIDC_JWKS);
  if (PRODUCTION) throw new Error('OIDC_JWKS is not defined');

  console.warn('[OIDC] OIDC_JWKS no definido: clave efímera (solo desarrollo)');
  const { privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
  });
  return {
    keys: [{ ...privateKey.export({ format: 'jwk' }), use: 'sig', alg: 'RS256' }],
  };
}

function loadCookieKeys(): string[] {
  const keys = process.env.OIDC_COOKIE_KEYS?.split(',').filter(Boolean);
  if (keys?.length) return keys;
  if (PRODUCTION) throw new Error('OIDC_COOKIE_KEYS is not defined');
  return [crypto.randomBytes(32).toString('hex')];
}

/** `findAccount`: perfil de Fitconnect → claims estándar de OpenID Connect. */
export function buildFindAccount(orm: MikroORM) {
  return async (_ctx: unknown, id: string) => {
    const user = await orm.em
      .fork()
      .findOne(User, { id }, { filters: false, populate: ['pictureUrl'] });

    if (!user || !user.isActive || user.isBlocked) return undefined;

    return {
      accountId: user.id,
      async claims() {
        return {
          sub: user.id,
          email: user.email,
          email_verified: user.isVerified,
          name: [user.name, user.surname].filter(Boolean).join(' ') || undefined,
          given_name: user.name ?? undefined,
          family_name: user.surname ?? undefined,
          preferred_username: user.nickname,
          picture: user.pictureUrl?.url,
          phone_number: user.phoneNumber ?? undefined,
          updated_at: Math.floor(user.updated_at.getTime() / 1000),
        };
      },
    };
  };
}

export async function createOidcProvider(
  orm: MikroORM
): Promise<OidcProvider> {
  const { default: Provider } = await import('oidc-provider');

  const provider = new Provider(getOidcIssuer(), {
    adapter: createOidcAdapter(orm),
    findAccount: buildFindAccount(orm),
    jwks: await loadJwks(),
    cookies: { keys: loadCookieKeys() },

    // Los clientes viven en la tabla oauth_client (adapter 'Client').
    extraClientMetadata: { properties: ['first_party'] },

    scopes: ['openid', 'profile', 'email', 'phone', 'offline_access'],
    claims: {
      openid: ['sub'],
      profile: [
        'name',
        'given_name',
        'family_name',
        'preferred_username',
        'picture',
        'updated_at',
      ],
      email: ['email', 'email_verified'],
      phone: ['phone_number'],
    },

    // Solo Authorization Code + PKCE obligatorio (también con client secret).
    pkce: { required: () => true },

    features: {
      devInteractions: { enabled: false },
      revocation: { enabled: true },
      introspection: { enabled: true },
      rpInitiatedLogout: { enabled: true },
    },

    interactions: {
      url: (_ctx: unknown, interaction: { uid: string }) =>
        `/interaction/${interaction.uid}`,
    },

    ttl: {
      AccessToken: 60 * 60,
      AuthorizationCode: 60,
      IdToken: 60 * 60,
      RefreshToken: 30 * 24 * 60 * 60,
      Interaction: 10 * 60,
      Session: 14 * 24 * 60 * 60,
      Grant: 30 * 24 * 60 * 60,
    },
  });

  // Detrás de un proxy (Heroku, nginx…) para que el issuer https se respete.
  provider.proxy = true;

  provider.on('server_error', (_ctx: unknown, err: Error) =>
    console.error('[OIDC] server_error', err)
  );

  return provider;
}
