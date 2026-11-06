import { Migration } from '@mikro-orm/migrations';

/**
 * Fitconnect como Identity Provider (OIDC) — migración aditiva.
 *
 * - oauth_client: aplicaciones cliente registradas (p. ej. Fitkal).
 * - oidc_payload: almacén del adapter de oidc-provider (sesiones, codes,
 *   grants, refresh tokens…). No toca ninguna tabla existente.
 */
export class Migration20261008100000 extends Migration {
  override async up(): Promise<void> {
    this.addSql(
      `create table "oauth_client" ("id" uuid not null, "created_at" timestamptz not null, "updated_at" timestamptz not null, "client_id" varchar(255) not null, "client_secret_encrypted" varchar(255) null, "client_name" varchar(255) not null, "redirect_uris" jsonb not null, "post_logout_redirect_uris" jsonb not null, "grant_types" jsonb not null, "scope" varchar(255) not null default 'openid profile email offline_access', "token_endpoint_auth_method" varchar(255) not null default 'client_secret_basic', "is_first_party" boolean not null default false, "is_active" boolean not null default true, constraint "oauth_client_pkey" primary key ("id"));`
    );
    this.addSql(
      `alter table "oauth_client" add constraint "oauth_client_client_id_unique" unique ("client_id");`
    );

    this.addSql(
      `create table "oidc_payload" ("id" uuid not null default gen_random_uuid(), "model" varchar(255) not null, "oidc_id" varchar(255) not null, "payload" jsonb not null, "grant_id" varchar(255) null, "uid" varchar(255) null, "user_code" varchar(255) null, "expires_at" timestamptz null, "consumed_at" timestamptz null, constraint "oidc_payload_pkey" primary key ("id"));`
    );
    this.addSql(
      `alter table "oidc_payload" add constraint "oidc_payload_model_oidc_id_unique" unique ("model", "oidc_id");`
    );
    this.addSql(
      `create index "oidc_payload_grant_id_index" on "oidc_payload" ("grant_id");`
    );
    this.addSql(
      `create index "oidc_payload_uid_index" on "oidc_payload" ("uid");`
    );
    this.addSql(
      `create index "oidc_payload_user_code_index" on "oidc_payload" ("user_code");`
    );
    this.addSql(
      `create index "oidc_payload_expires_at_index" on "oidc_payload" ("expires_at");`
    );
  }

  override async down(): Promise<void> {
    this.addSql(`drop table if exists "oidc_payload" cascade;`);
    this.addSql(`drop table if exists "oauth_client" cascade;`);
  }
}
