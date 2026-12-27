import { knex, SqlEntityManager } from '@mikro-orm/postgresql';

import { CurrentUser } from '../../types/common.type';
import { UserRoleEnum } from '../../types/enums';
import { ReportService } from '../report.service';

const COMPANY_ID = '11111111-1111-1111-1111-111111111111';

interface MonthRow {
  month: string;
  /** En céntimos, y como texto: así devuelve Postgres un SUM de bigint. */
  amount: string;
}

/**
 * Knex real sin base de datos: compila cada consulta, la apunta y responde con
 * las filas dadas para cobros y periodos. El resto del informe sale vacío.
 */
function reportWith(rows: { charged?: MonthRow[]; estimated?: MonthRow[] }) {
  const queries: { sql: string; bindings: unknown[] }[] = [];

  class OfflineClient extends (knex as any).Client {
    _driver() {
      return {};
    }
    async acquireConnection() {
      return {};
    }
    async releaseConnection() {}
    async _query(_connection: unknown, query: any) {
      queries.push({ sql: query.sql, bindings: query.bindings });
      if (/from "subscription_period"/.test(query.sql)) {
        query.response = rows.estimated ?? [];
      } else if (
        /from "transaction"/.test(query.sql) &&
        /sum\(/i.test(query.sql)
      ) {
        query.response = rows.charged ?? [];
      } else {
        query.response = /group by/.test(query.sql) ? [] : [{}];
      }
      return query;
    }
    processResponse(query: any) {
      return query.response;
    }
    wrapIdentifierImpl(value: string) {
      return value === '*' ? value : `"${value}"`;
    }
  }

  const em = {
    getKnex: () => knex({ client: OfflineClient as any }),
  } as unknown as SqlEntityManager;

  const currentUser = {
    contextRole: UserRoleEnum.ADMIN,
    activeCompanyId: COMPANY_ID,
  } as unknown as CurrentUser;

  return {
    async metrics() {
      const response = await new ReportService().getReportMetrics(
        em,
        currentUser
      );
      return (response as any).metrics;
    },
    query(table: string) {
      const found = queries.filter(
        q => q.sql.includes(`from "${table}"`) && /sum\(/i.test(q.sql)
      );
      expect(found).toHaveLength(1);
      return found[0];
    },
  };
}

describe('ReportService — charged and estimated revenue', () => {
  it('should report only charged revenue when there are no External Plans', async () => {
    const metrics = await reportWith({
      charged: [
        { month: '2026-01', amount: '4550' },
        { month: '2026-02', amount: '3000' },
      ],
    }).metrics();

    expect(metrics).toMatchObject({
      totalRevenue: 75.5,
      revenueByMonth: [
        { month: '2026-01', amount: 45.5 },
        { month: '2026-02', amount: 30 },
      ],
      totalEstimatedRevenue: 0,
      estimatedRevenueByMonth: [],
    });
  });

  it('should report only estimated revenue when nothing was charged', async () => {
    const metrics = await reportWith({
      estimated: [
        { month: '2026-01', amount: '6000' },
        { month: '2026-03', amount: '2999' },
      ],
    }).metrics();

    expect(metrics).toMatchObject({
      totalRevenue: 0,
      revenueByMonth: [],
      totalEstimatedRevenue: 89.99,
      estimatedRevenueByMonth: [
        { month: '2026-01', amount: 60 },
        { month: '2026-03', amount: 29.99 },
      ],
    });
  });

  it('should keep both figures apart when the company uses both kinds of plan', async () => {
    const metrics = await reportWith({
      charged: [{ month: '2026-01', amount: '4500' }],
      estimated: [{ month: '2026-01', amount: '3000' }],
    }).metrics();

    expect(metrics).toMatchObject({
      totalRevenue: 45,
      revenueByMonth: [{ month: '2026-01', amount: 45 }],
      totalEstimatedRevenue: 30,
      estimatedRevenueByMonth: [{ month: '2026-01', amount: 30 }],
    });
  });

  it('should not add refunds as revenue, and discount them from their charge', async () => {
    const report = reportWith({});
    await report.metrics();
    const { sql, bindings } = report.query('transaction');

    expect(sql).toContain('not "type" = ?');
    expect(bindings).toContain('refund');
    expect(sql).toMatch(/sum\(amount - amount_refunded\)/i);
    expect(bindings).toEqual(
      expect.arrayContaining(['succeeded', 'partially_refunded', 'refunded'])
    );
    expect(bindings).not.toContain('failed');
    expect(bindings).not.toContain('pending');
  });

  it('should estimate from the stored Reference Price of periods already started', async () => {
    const report = reportWith({});
    await report.metrics();
    const { sql } = report.query('subscription_period');

    expect(sql).toMatch(/sum\(sp\.reference_price\)/i);
    expect(sql).toContain('"sp"."reference_price" is not null');
    expect(sql).toMatch(/sp\.period_start <= now\(\)/i);
    // El precio actual del plan no puede reescribir el histórico.
    expect(sql).not.toContain('"plan"');
  });

  it('should place each amount in its month as seen in the gym, not in UTC', async () => {
    const report = reportWith({});
    await report.metrics();

    // Un periodo que empieza el día 1 a las 00:00 en Madrid es aún del mes
    // anterior en UTC.
    for (const [table, column] of [
      ['transaction', 'created_at'],
      ['subscription_period', 'sp.period_start'],
    ]) {
      const { sql, bindings } = report.query(table);
      expect(sql).toContain(`to_char(${column} at time zone ?, 'YYYY-MM')`);
      expect(bindings).toContain('Europe/Madrid');
    }
  });

  it('should read only the active company', async () => {
    const report = reportWith({});
    await report.metrics();

    const charged = report.query('transaction');
    expect(charged.sql).toContain('"company_id" = ?');
    expect(charged.bindings).toContain(COMPANY_ID);

    const estimated = report.query('subscription_period');
    expect(estimated.sql).toContain('"s"."company_id" = ?');
    expect(estimated.bindings).toContain(COMPANY_ID);
  });
});
