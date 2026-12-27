import { SqlEntityManager } from '@mikro-orm/postgresql';

import { APP_TIME_ZONE } from '../constants/timezone';
import { CHARGED_STATUSES, TransactionType } from '../entities/Transaction';
import { CurrentUser, ServiceResponse } from '../types/common.type';
import { UserRoleEnum } from '../types/enums';
import {
  createServiceResponse,
  ForbiddenError,
  UnauthorizedError,
} from '../utils/errors.util';

const AGE_RANGES: { range: string; min: number; max: number | null }[] = [
  { range: '18-25', min: 18, max: 25 },
  { range: '26-35', min: 26, max: 35 },
  { range: '36-45', min: 36, max: 45 },
  { range: '46+', min: 46, max: null },
];

interface Revenue {
  /** En euros. */
  total: number;
  byMonth: { month: string; amount: number }[];
}

export class ReportService {
  public async getReportMetrics(
    em: SqlEntityManager,
    currentUser: CurrentUser
  ): Promise<ServiceResponse> {
    if (!currentUser) throw new UnauthorizedError();
    if (currentUser.contextRole !== UserRoleEnum.ADMIN)
      throw new ForbiddenError();

    const knex = em.getKnex();
    const companyId = currentUser.activeCompanyId;

    const [
      userTotals,
      newUsersByMonth,
      churnedUsersByMonth,
      usersByAgeRange,
      chargedRevenue,
      estimatedRevenue,
      productsSold,
      promotionsApplied,
      promotionsAppliedByMonth,
      subscriptionsByMonth,
      schedulesByMonth,
      transactionsByMonth,
    ] = await Promise.all([
      this.getUserTotals(knex, companyId),
      this.getUsersByMonth(knex, companyId, 'created_at'),
      this.getUsersByMonth(knex, companyId, 'churned_at'),
      this.getUsersByAgeRange(knex, companyId),
      this.getChargedRevenue(knex, companyId),
      this.getEstimatedRevenue(knex, companyId),
      this.getProductsSold(knex, companyId),
      this.getPromotionsApplied(knex, companyId),
      this.getPromotionsAppliedByMonth(knex, companyId),
      this.getSubscriptionsByMonth(knex, companyId),
      this.getSchedulesByMonth(knex, companyId),
      this.getTransactionsByMonth(knex, companyId),
    ]);

    const metrics = {
      totalUsers: userTotals.totalUsers,
      churnedUsers: userTotals.churnedUsers,
      newUsersByMonth,
      churnedUsersByMonth,
      usersByAgeRange,
      totalRevenue: chargedRevenue.total,
      revenueByMonth: chargedRevenue.byMonth,
      totalEstimatedRevenue: estimatedRevenue.total,
      estimatedRevenueByMonth: estimatedRevenue.byMonth,
      productsSold,
      promotionsApplied,
      promotionsAppliedByMonth,
      subscriptionsByMonth,
      schedulesByMonth,
      transactionsByMonth,
    };

    return createServiceResponse(200, 'Report metrics found', true, {
      metrics,
    });
  }

  private async getUserTotals(knex: any, companyId?: string | null) {
    const [result] = await knex('user as u')
      .join('user_role as ur', 'u.id', 'ur.user_id')
      .where('ur.company_id', companyId)
      .select([
        knex.raw('COUNT(DISTINCT u.id) as totalusers'),
        // "Baja" = un admin marcó al usuario como inactivo (is_active = false),
        // no is_blocked — bloquear es una restricción de acceso distinta.
        knex.raw(
          'COUNT(DISTINCT CASE WHEN u.is_active = false THEN u.id END) as churnedusers'
        ),
      ]);

    return {
      totalUsers: Number(result.totalusers) || 0,
      churnedUsers: Number(result.churnedusers) || 0,
    };
  }

  private async getUsersByMonth(
    knex: any,
    companyId: string | null | undefined,
    dateColumn: 'created_at' | 'churned_at'
  ) {
    const rows = await knex('user as u')
      .join('user_role as ur', 'u.id', 'ur.user_id')
      .where('ur.company_id', companyId)
      .whereNotNull(`u.${dateColumn}`)
      .select([
        knex.raw(
          `to_char(date_trunc('month', u.${dateColumn}), 'YYYY-MM') as month`
        ),
        knex.raw('COUNT(DISTINCT u.id) as count'),
      ])
      .groupBy('month')
      .orderBy('month', 'asc');

    return rows.map((row: any) => ({
      month: row.month,
      count: Number(row.count) || 0,
    }));
  }

  private async getUsersByAgeRange(knex: any, companyId?: string | null) {
    const rows = await knex('user as u')
      .join('user_role as ur', 'u.id', 'ur.user_id')
      .where('ur.company_id', companyId)
      .whereNotNull('u.birth_date')
      .select([knex.raw('EXTRACT(YEAR FROM AGE(u.birth_date)) as age')]);

    const counts = AGE_RANGES.map(bucket => ({
      range: bucket.range,
      count: 0,
    }));
    rows.forEach((row: any) => {
      const age = Number(row.age);
      const bucketIndex = AGE_RANGES.findIndex(
        bucket =>
          age >= bucket.min && (bucket.max === null || age <= bucket.max)
      );
      if (bucketIndex >= 0) counts[bucketIndex].count += 1;
    });

    return counts;
  }

  /**
   * Lo cobrado por la plataforma, en el mes del cobro.
   *
   * @remarks Un reembolso es otra transacción `succeeded` con importe positivo:
   * no se suma, se descuenta del cobro que devuelve (`amount_refunded`).
   */
  private async getChargedRevenue(
    knex: any,
    companyId?: string | null
  ): Promise<Revenue> {
    const rows = await knex('transaction')
      .where('company_id', companyId)
      .whereIn('status', CHARGED_STATUSES)
      .whereNot('type', TransactionType.REFUND)
      .select([
        knex.raw("to_char(created_at at time zone ?, 'YYYY-MM') as month", [
          APP_TIME_ZONE,
        ]),
        knex.raw('SUM(amount - amount_refunded) as amount'),
      ])
      .groupBy('month')
      .orderBy('month', 'asc');

    return this.toRevenue(rows);
  }

  /**
   * Lo estimado de los **External Plans**: el **Reference Price** guardado en
   * cada **Subscription Period**, en el mes en que empieza. Nunca es dinero
   * cobrado (ADR 0007).
   *
   * @remarks Solo los External Plans llevan `reference_price`. Un periodo
   * programado aún no ha empezado, y uno anulado ya no tiene fila.
   */
  private async getEstimatedRevenue(
    knex: any,
    companyId?: string | null
  ): Promise<Revenue> {
    const rows = await knex('subscription_period as sp')
      .join('subscription as s', 'sp.subscription_id', 's.id')
      .where('s.company_id', companyId)
      .whereNotNull('sp.reference_price')
      .whereRaw('sp.period_start <= now()')
      .select([
        knex.raw(
          "to_char(sp.period_start at time zone ?, 'YYYY-MM') as month",
          [APP_TIME_ZONE]
        ),
        knex.raw('SUM(sp.reference_price) as amount'),
      ])
      .groupBy('month')
      .orderBy('month', 'asc');

    return this.toRevenue(rows);
  }

  /** De céntimos por mes a euros; suma en céntimos para no arrastrar decimales. */
  private toRevenue(rows: { month: string; amount: string }[]): Revenue {
    const totalCents = rows.reduce((sum, row) => sum + Number(row.amount), 0);

    return {
      total: totalCents / 100,
      byMonth: rows.map(row => ({
        month: row.month,
        amount: Number(row.amount) / 100,
      })),
    };
  }

  private async getProductsSold(knex: any, companyId?: string | null) {
    const [result] = await knex('product_purchase')
      .where('company_id', companyId)
      .select([knex.raw('COALESCE(SUM(quantity), 0) as total')]);

    return Number(result.total) || 0;
  }

  /**
   * No existe todavía un flujo que registre "canjes" de promoción — se usa
   * la propia tabla de promociones: "aplicadas" = actualmente activas
   * (visibles/en vigor para los usuarios), y "por mes" = dadas de alta por
   * mes, igual que el resto de métricas de altas.
   */
  private async getPromotionsApplied(knex: any, companyId?: string | null) {
    const [result] = await knex('promotion')
      .where('company_id', companyId)
      .where('is_active', true)
      .select([knex.raw('COUNT(*) as total')]);

    return Number(result.total) || 0;
  }

  private async getPromotionsAppliedByMonth(
    knex: any,
    companyId?: string | null
  ) {
    const rows = await knex('promotion')
      .where('company_id', companyId)
      .select([
        knex.raw(
          "to_char(date_trunc('month', created_at), 'YYYY-MM') as month"
        ),
        knex.raw('COUNT(*) as count'),
      ])
      .groupBy('month')
      .orderBy('month', 'asc');

    return rows.map((row: any) => ({
      month: row.month,
      count: Number(row.count) || 0,
    }));
  }

  /** Altas de suscripción por mes (mismo criterio de "activa" que getAdminStats). */
  private async getSubscriptionsByMonth(knex: any, companyId?: string | null) {
    const rows = await knex('subscription')
      .where('company_id', companyId)
      .where('status', 'active')
      .select([
        knex.raw(
          "to_char(date_trunc('month', created_at), 'YYYY-MM') as month"
        ),
        knex.raw('COUNT(*) as count'),
      ])
      .groupBy('month')
      .orderBy('month', 'asc');

    return rows.map((row: any) => ({
      month: row.month,
      count: Number(row.count) || 0,
    }));
  }

  /** Clases por mes según su fecha de inicio (no de alta), para reflejar el volumen real agendado. */
  private async getSchedulesByMonth(knex: any, companyId?: string | null) {
    const rows = await knex('schedule')
      .where('company_id', companyId)
      .select([
        knex.raw(
          "to_char(date_trunc('month', start_date), 'YYYY-MM') as month"
        ),
        knex.raw('COUNT(*) as count'),
      ])
      .groupBy('month')
      .orderBy('month', 'asc');

    return rows.map((row: any) => ({
      month: row.month,
      count: Number(row.count) || 0,
    }));
  }

  /** Transacciones por mes (todos los estados, igual que el total de getAdminStats). */
  private async getTransactionsByMonth(knex: any, companyId?: string | null) {
    const rows = await knex('transaction')
      .where('company_id', companyId)
      .select([
        knex.raw(
          "to_char(date_trunc('month', created_at), 'YYYY-MM') as month"
        ),
        knex.raw('COUNT(*) as count'),
      ])
      .groupBy('month')
      .orderBy('month', 'asc');

    return rows.map((row: any) => ({
      month: row.month,
      count: Number(row.count) || 0,
    }));
  }
}
