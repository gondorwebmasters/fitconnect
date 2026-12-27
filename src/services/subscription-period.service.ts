import { RequiredEntityData } from '@mikro-orm/core';
import moment from 'moment';

import { Invoice } from '../entities/Invoice';
import { Plan, PlanInterval } from '../entities/Plan';
import { Subscription } from '../entities/Subscription';

import { BaseService } from './base.service';

/** Datos de una suscripción nueva; las fechas de periodo las pone el dueño. */
type NewSubscriptionData = Omit<
  RequiredEntityData<Subscription>,
  'currentPeriodStart' | 'currentPeriodEnd' | 'nextBillingDate'
>;

/**
 * Único dueño de las fechas de periodo de una **Subscription**: nadie más
 * escribe `currentPeriodStart` ni `currentPeriodEnd`. Cada método nombra qué le
 * pasa al periodo, no qué campo cambia, para que registrar cada
 * **Subscription Period** (ADR 0007) se resuelva aquí dentro.
 *
 * @remarks Ningún método hace `flush`: los cambios viajan en el del llamador.
 * Los que cambian un periodo existente son asíncronos aunque hoy no consulten
 * nada, porque registrarlo exigirá leer los que ya hay.
 */
export class SubscriptionPeriodService extends BaseService {
  /** Crea la suscripción con su primer periodo y la deja persistida. */
  public createWithFirstPeriod(
    data: NewSubscriptionData,
    start: Date,
    end: Date
  ): Subscription {
    const subscription = this.em.create(Subscription, {
      ...data,
      currentPeriodStart: start,
      currentPeriodEnd: end,
      nextBillingDate: end,
    } as RequiredEntityData<Subscription>);

    this.em.persist(subscription);
    return subscription;
  }

  /** Empieza en `start` un periodo completo del plan de la suscripción. */
  public async startPeriod(
    subscription: Subscription,
    start: Date
  ): Promise<void> {
    this.setPeriod(
      subscription,
      start,
      this.calculatePeriodEnd(start, subscription.plan)
    );
  }

  /**
   * Un cobro ha salido bien: empieza hoy el periodo que paga su factura.
   *
   * @remarks Si el periodo empieza después de `today` no se toca: ya se abrió
   * antes de cobrar (reanudar, reactivar, fin de trial) y es ese el que se paga.
   */
  public async startPaidPeriod(
    subscription: Subscription,
    today: Date,
    _invoice: Invoice
  ): Promise<void> {
    const alreadyOpened =
      !!subscription.currentPeriodStart &&
      subscription.currentPeriodStart > today;
    if (alreadyOpened) return;

    await this.startPeriod(subscription, today);
  }

  /** Mueve entero el periodo de una **Suscripción Futura**, trial incluido. */
  public async movePeriod(
    subscription: Subscription,
    plan: Plan,
    start: Date
  ): Promise<void> {
    if (!subscription.trialStart || !subscription.trialEnd) {
      this.setPeriod(subscription, start, this.calculatePeriodEnd(start, plan));
      return;
    }

    const trialDays = moment(subscription.trialEnd).diff(
      moment(subscription.trialStart),
      'days'
    );
    subscription.trialStart = start;
    subscription.trialEnd = this.addDays(start, trialDays);
    this.setPeriod(subscription, start, subscription.trialEnd);
  }

  /** Pasa el periodo en curso a otro plan: mismo inicio, fin recalculado. */
  public async changePeriodPlan(
    subscription: Subscription,
    newPlan: Plan,
    now: Date
  ): Promise<void> {
    subscription.plan = newPlan;
    subscription.currentPeriodEnd = this.calculatePeriodEnd(
      subscription.currentPeriodStart ?? now,
      newPlan
    );
    subscription.nextBillingDate = subscription.currentPeriodEnd;
  }

  /**
   * Alarga o acorta el periodo en curso. No toca el próximo cobro: el ajuste de
   * administrador fija ambas fechas por separado.
   */
  public async changePeriodEnd(
    subscription: Subscription,
    end: Date
  ): Promise<void> {
    subscription.currentPeriodEnd = end;
  }

  /**
   * **Radical Cancellation**: el periodo en curso acaba ahora. En una
   * Suscripción Futura, que aún no ha empezado, equivale a anularlo.
   */
  public async cutPeriod(subscription: Subscription, now: Date): Promise<void> {
    subscription.currentPeriodEnd = now;
  }

  /** Fin de un periodo completo de `plan` que empieza en `start`. */
  public calculatePeriodEnd(start: Date, plan: Plan): Date {
    const count = plan.intervalCount ?? 1;
    switch (plan.interval) {
      case PlanInterval.DAY:
        return this.addDays(start, count);
      case PlanInterval.WEEK:
        return this.addDays(start, count * 7);
      case PlanInterval.MONTH:
        return this.addMonths(start, count);
      case PlanInterval.YEAR:
        return this.addYears(start, count);
      default:
        return this.addMonths(start, 1);
    }
  }

  private setPeriod(subscription: Subscription, start: Date, end: Date): void {
    subscription.currentPeriodStart = start;
    subscription.currentPeriodEnd = end;
    subscription.nextBillingDate = end;
  }
}
