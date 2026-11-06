import { MikroORM } from '@mikro-orm/core';

import { OauthClient } from '../entities/OauthClient';
import { OidcPayload } from '../entities/OidcPayload';

import { decryptSecret } from './secret-crypto';

type AdapterPayload = Record<string, any>;

/** Convierte una fila `OauthClient` en los metadatos que espera oidc-provider. */
export function toClientMetadata(client: OauthClient): AdapterPayload {
  const isPublic = client.tokenEndpointAuthMethod === 'none';
  return {
    client_id: client.clientId,
    client_name: client.clientName,
    ...(isPublic || !client.clientSecretEncrypted
      ? {}
      : { client_secret: decryptSecret(client.clientSecretEncrypted) }),
    redirect_uris: client.redirectUris,
    post_logout_redirect_uris: client.postLogoutRedirectUris,
    grant_types: client.grantTypes,
    response_types: ['code'],
    scope: client.scope,
    token_endpoint_auth_method: client.tokenEndpointAuthMethod,
    // Propiedad propia (extraClientMetadata) para saltar el consentimiento.
    first_party: client.isFirstParty,
  };
}

/**
 * Crea la clase Adapter que `oidc-provider` instancia una vez por modelo.
 *
 * - `Client`: solo lectura sobre la tabla `oauth_client` (clientes inactivos
 *   se tratan como inexistentes).
 * - El resto de modelos se guardan en `oidc_payload`.
 */
export function createOidcAdapter(orm: MikroORM) {
  return class MikroOrmAdapter {
    constructor(private readonly model: string) {}

    private get em() {
      return orm.em.fork();
    }

    private hydrate(row: OidcPayload | null): AdapterPayload | undefined {
      if (!row) return undefined;
      if (row.expiresAt && row.expiresAt.getTime() <= Date.now()) {
        return undefined;
      }
      return {
        ...row.payload,
        ...(row.consumedAt
          ? { consumed: Math.floor(row.consumedAt.getTime() / 1000) }
          : {}),
      };
    }

    async upsert(
      id: string,
      payload: AdapterPayload,
      expiresIn: number
    ): Promise<void> {
      const em = this.em;
      await em.upsert(
        OidcPayload,
        {
          model: this.model,
          oidcId: id,
          payload,
          grantId: payload.grantId ?? null,
          uid: payload.uid ?? null,
          userCode: payload.userCode ?? null,
          expiresAt: expiresIn ? new Date(Date.now() + expiresIn * 1000) : null,
        },
        { onConflictFields: ['model', 'oidcId'] }
      );
    }

    async find(id: string): Promise<AdapterPayload | undefined> {
      if (this.model === 'Client') {
        const client = await this.em.findOne(OauthClient, {
          clientId: id,
          isActive: true,
        });
        return client ? toClientMetadata(client) : undefined;
      }
      return this.hydrate(
        await this.em.findOne(OidcPayload, { model: this.model, oidcId: id })
      );
    }

    async findByUid(uid: string): Promise<AdapterPayload | undefined> {
      return this.hydrate(
        await this.em.findOne(OidcPayload, { model: this.model, uid })
      );
    }

    async findByUserCode(userCode: string): Promise<AdapterPayload | undefined> {
      return this.hydrate(
        await this.em.findOne(OidcPayload, { model: this.model, userCode })
      );
    }

    async consume(id: string): Promise<void> {
      await this.em.nativeUpdate(
        OidcPayload,
        { model: this.model, oidcId: id },
        { consumedAt: new Date() }
      );
    }

    async destroy(id: string): Promise<void> {
      await this.em.nativeDelete(OidcPayload, {
        model: this.model,
        oidcId: id,
      });
    }

    async revokeByGrantId(grantId: string): Promise<void> {
      await this.em.nativeDelete(OidcPayload, { grantId });
    }
  };
}

/** Borra los payloads caducados. Pensado para el cron de limpieza. */
export async function deleteExpiredOidcPayloads(
  orm: MikroORM
): Promise<number> {
  return orm.em
    .fork()
    .nativeDelete(OidcPayload, { expiresAt: { $lt: new Date() } });
}
