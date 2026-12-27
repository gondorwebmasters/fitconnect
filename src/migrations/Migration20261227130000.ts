import { Migration } from '@mikro-orm/migrations';

/**
 * Añade a la suscripción **por qué terminó** (`closing_reason`) — ADR 0007.
 *
 * Una **Radical Cancellation** y un vencimiento normal acababan en el mismo
 * estado, `canceled`, y solo el segundo se puede renovar.
 *
 * Las ya cerradas lo reciben de su historial: manda el último cierre anotado,
 * porque una suscripción pudo reactivarse y volver a cerrarse. Las que no
 * tienen un cierre radical vencieron. Una anulada antes de empezar se reconoce
 * por sus fechas: su inicio es posterior a su fin.
 */
export class Migration20261227130000 extends Migration {
  override async up(): Promise<void> {
    this.addSql(
      `alter table "subscription" add column "closing_reason" text check ("closing_reason" in ('expired', 'radical_cancellation', 'annulled')) null;`
    );
    this.addSql(`
      update "subscription" set "closing_reason" = case
        when (
          select "entry"."value"->>'event'
          from jsonb_array_elements(
            case when jsonb_typeof("metadata"->'history') = 'array'
              then "metadata"->'history' else '[]'::jsonb end
          ) with ordinality as "entry"("value", "position")
          where "entry"."value"->>'event' in ('radical_canceled', 'canceled')
          order by "entry"."position" desc
          limit 1
        ) is distinct from 'radical_canceled' then 'expired'
        when "current_period_start" > "ended_at" then 'annulled'
        else 'radical_cancellation'
      end
      where "status" = 'canceled';
    `);
  }

  override async down(): Promise<void> {
    this.addSql(`alter table "subscription" drop column "closing_reason";`);
  }
}
