import { Migration20261227120000 } from '../Migration20261227120000';

/**
 * La migración que crea `subscription_period` y da a cada suscripción existente
 * su único periodo (ADR 0007).
 */
describe('Migration20261227120000 — one Subscription Period per existing subscription', () => {
  let migration: Migration20261227120000;

  beforeEach(() => {
    migration = new Migration20261227120000({} as any, {} as any);
  });

  function queries(): string[] {
    return migration
      .getQueries()
      .map(query => String(query).replace(/\s+/g, ' ').trim());
  }

  async function backfill(): Promise<string> {
    await migration.up();
    const inserts = queries().filter(q => /^insert into/i.test(q));
    expect(inserts).toHaveLength(1);
    return inserts[0];
  }

  it('should create the table before filling it', async () => {
    await migration.up();

    expect(queries()[0]).toMatch(/^create table "subscription_period"/i);
    expect(queries().at(-1)).toMatch(/^insert into "subscription_period"/i);
  });

  it('should read one row per subscription, with its current dates', async () => {
    const sql = await backfill();

    expect(sql).toMatch(
      /s\."id", s\."current_period_start", s\."current_period_end"/
    );
    // Solo se cruza con su plan (N:1), que no puede multiplicar filas.
    expect(sql.match(/\bjoin\b/gi)).toHaveLength(1);
    expect(sql).toMatch(/join "plan" p on p\."id" = s\."plan_id"/);
  });

  it('should skip subscriptions without dates or annulled before starting', async () => {
    const sql = await backfill();

    expect(sql).toContain('s."current_period_start" is not null');
    expect(sql).toContain('s."current_period_end" is not null');
    expect(sql).toContain('s."current_period_end" >= s."current_period_start"');
  });

  it('should keep the Reference Price only for External Plans with a numeric price', async () => {
    const sql = await backfill();

    expect(sql).toMatch(
      /case when p\."amount" = 0 and p\."metadata"->>'price' ~/
    );
  });

  it('should recognise backdated subscriptions', async () => {
    const sql = await backfill();

    expect(sql).toContain(
      `case when s."metadata"->>'backdated' = 'true' then 'backdated' else 'signup' end`
    );
  });

  it('should drop the table on the way down', async () => {
    await migration.down();

    expect(queries()).toEqual([
      'drop table if exists "subscription_period" cascade;',
    ]);
  });
});
