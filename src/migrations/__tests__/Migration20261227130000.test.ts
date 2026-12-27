import { Migration20261227130000 } from '../Migration20261227130000';

/**
 * La migración que añade el motivo de cierre y lo rellena en las suscripciones
 * ya cerradas a partir de su historial — ADR 0007.
 */
describe('Migration20261227130000 — records why a subscription ended', () => {
  let migration: Migration20261227130000;

  beforeEach(() => {
    migration = new Migration20261227130000({} as any, {} as any);
  });

  const queries = () =>
    migration.getQueries().map(query => String(query).replace(/\s+/g, ' '));

  it('should add the nullable column before filling it', async () => {
    await migration.up();

    const [ddl, backfill] = queries();
    expect(ddl).toContain(
      `add column "closing_reason" text check ("closing_reason" in ('expired', 'radical_cancellation', 'annulled')) null`
    );
    expect(backfill).toMatch(/^\s*update "subscription" set "closing_reason"/);
  });

  it('should only fill subscriptions that are already closed', async () => {
    await migration.up();

    expect(queries()[1]).toMatch(/end where "status" = 'canceled';\s*$/);
  });

  it('should decide by the last closing event in the history', async () => {
    await migration.up();

    const backfill = queries()[1];
    expect(backfill).toContain(`in ('radical_canceled', 'canceled')`);
    expect(backfill).toContain(`order by "entry"."position" desc limit 1`);
  });

  it('should tell an annulled future by its dates, before anything else', async () => {
    await migration.up();

    expect(queries()[1]).toContain(
      `set "closing_reason" = case when "current_period_start" > "ended_at" then 'annulled'`
    );
  });

  it('should treat one that ended before its period did as cut on purpose', async () => {
    await migration.up();

    expect(queries()[1]).toContain(
      `when "current_period_end" > "ended_at" then 'radical_cancellation'`
    );
  });

  it('should treat a missing radical cancellation, or history, as an expiry', async () => {
    await migration.up();

    const backfill = queries()[1];
    expect(backfill).toContain(`else '[]'::jsonb end`);
    expect(backfill).toContain(
      `= 'radical_canceled' then 'radical_cancellation' else 'expired' end`
    );
  });

  it('should drop the column on the way down', async () => {
    await migration.down();

    expect(queries()).toEqual([
      `alter table "subscription" drop column "closing_reason";`,
    ]);
  });
});
