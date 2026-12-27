import { Migration } from '@mikro-orm/migrations';

/**
 * **Subscription Period** (ADR 0007): cada tramo de acceso de una suscripción
 * queda registrado aparte.
 *
 * Las suscripciones existentes reciben un único periodo con sus fechas
 * actuales; las cadenas antiguas no se unen. En los **External Plans** guarda el
 * **Reference Price** vigente al migrar. Lo que no tiene fechas no recibe nada,
 * y tampoco una Suscripción Futura anulada antes de empezar (su fin quedó antes
 * que su inicio): nunca dio acceso.
 */
export class Migration20261227120000 extends Migration {
  override async up(): Promise<void> {
    this.addSql(
      `create table "subscription_period" ("id" uuid not null, "created_at" timestamptz not null, "updated_at" timestamptz not null, "subscription_id" uuid not null, "period_start" timestamptz not null, "period_end" timestamptz not null, "original_end" timestamptz null, "origin" text check ("origin" in ('signup', 'renewal', 'backdated')) not null, "reference_price" bigint null, "invoice_id" uuid null, constraint "subscription_period_pkey" primary key ("id"));`
    );
    this.addSql(
      `create index "subscription_period_subscription_id_index" on "subscription_period" ("subscription_id");`
    );
    this.addSql(
      `create index "subscription_period_period_start_index" on "subscription_period" ("period_start");`
    );
    this.addSql(
      `alter table "subscription_period" add constraint "subscription_period_subscription_id_foreign" foreign key ("subscription_id") references "subscription" ("id") on update cascade on delete cascade;`
    );
    this.addSql(
      `alter table "subscription_period" add constraint "subscription_period_invoice_id_foreign" foreign key ("invoice_id") references "invoice" ("id") on update cascade on delete set null;`
    );

    // Un `metadata.price` que no sea un número se queda sin precio en vez de
    // abortar la migración entera.
    this.addSql(`
      insert into "subscription_period"
        ("id", "created_at", "updated_at", "subscription_id", "period_start", "period_end", "origin", "reference_price")
      select
        gen_random_uuid(), now(), now(), s."id", s."current_period_start", s."current_period_end",
        case when s."metadata"->>'backdated' = 'true' then 'backdated' else 'signup' end,
        case
          when p."amount" = 0 and p."metadata"->>'price' ~ '^[0-9]+([.][0-9]+)?$'
          then round((p."metadata"->>'price')::numeric)::bigint
        end
      from "subscription" s
      join "plan" p on p."id" = s."plan_id"
      where s."current_period_start" is not null
        and s."current_period_end" is not null
        and s."current_period_end" >= s."current_period_start";
    `);
  }

  override async down(): Promise<void> {
    this.addSql(`drop table if exists "subscription_period" cascade;`);
  }
}
