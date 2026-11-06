import { Entity, Property, t } from '@mikro-orm/core';

import { BaseEntity } from './BaseEntity';

/**
 * Aplicación cliente OAuth 2.0 / OIDC registrada en Fitconnect (el IdP),
 * p. ej. "Fitkal App". Se consulta desde el adapter de `oidc-provider`.
 *
 * `oidc-provider` compara el secreto en claro que presenta el cliente con el
 * `client_secret` de sus metadatos, así que un hash no sirve: el secreto se
 * guarda **cifrado** (AES-256-GCM, clave `OIDC_SECRETS_KEY`, ver
 * `oidc/secret-crypto.ts`) y el adapter lo descifra al cargar el cliente.
 */
@Entity()
export class OauthClient extends BaseEntity {
  @Property({ type: t.string, unique: true })
  clientId!: string;

  /** Secreto cifrado (iv.tag.datos en base64url). Null en clientes públicos. */
  @Property({ type: t.string, nullable: true })
  clientSecretEncrypted?: string | null;

  @Property({ type: t.string })
  clientName!: string;

  @Property({ type: t.json })
  redirectUris: string[] = [];

  @Property({ type: t.json })
  postLogoutRedirectUris: string[] = [];

  @Property({ type: t.json })
  grantTypes: string[] = ['authorization_code', 'refresh_token'];

  @Property({ type: t.string, default: 'openid profile email offline_access' })
  scope: string = 'openid profile email offline_access';

  /** client_secret_basic | client_secret_post | none */
  @Property({ type: t.string, default: 'client_secret_basic' })
  tokenEndpointAuthMethod: string = 'client_secret_basic';

  /** Cliente propio: se salta la pantalla de consentimiento. */
  @Property({ type: t.boolean, default: false })
  isFirstParty: boolean = false;

  @Property({ type: t.boolean, default: true })
  isActive: boolean = true;
}
