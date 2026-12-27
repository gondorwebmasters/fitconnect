import { RequiredEntityData } from '@mikro-orm/core';
import moment from 'moment';

import { Invoice } from '../entities/Invoice';
import { Plan, PlanInterval } from '../entities/Plan';
import { Subscription, SubscriptionStatus } from '../entities/Subscription';
import {
  SubscriptionPeriod,
  SubscriptionPeriodOrigin,
} from '../entities/SubscriptionPeriod';

import { BaseService } from './base.service';

/** Datos de una suscripción nueva; las fechas de periodo las pone el dueño. */
type NewSubscriptionData = Omit<
  RequiredEntityData<Subscription>,
  'currentPeriodStart' | 'currentPeriodEnd' | 'nextBillingDate'
>;

/**
 * Único dueño de las fechas de periodo de una **Subscription** y de sus
 * **Subscription Periods** (ADR 0007): nadie más escribe `currentPeriodStart`,
 * `currentPeriodEnd` ni un `SubscriptionPeriod`. Cada método nombra qué le pasa
 * al periodo, no qué campo cambia, y deja las dos cosas diciendo lo mismo.
 *
 * @remarks Ningún método hace `flush`: los cambios viajan en el del llamador.
 */
export class SubscriptionPeriodService extends BaseService {
  /**
   * Crea la suscripción con su primer periodo y la deja persistida.
   *
   * @remarks En un plan que la plataforma cobra, el periodo no se registra
   * hasta que se paga: antes no hay acceso concedido.
   */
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

    if (!this.awaitsPayment(subscription)) {
      const isBackdated = moment(start).isBefore(moment(), 'day');
      this.createPeriod(
        subscription,
        isBackdated
          ? SubscriptionPeriodOrigin.BACKDATED
          : SubscriptionPeriodOrigin.SIGNUP
      );
    }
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
    if (!this.awaitsPayment(subscription)) {
      await this.recordStartedPeriod(subscription);
    }
  }

  /**
   * Un cobro ha salido bien: empieza hoy el periodo que paga su factura.
   *
   * @remarks Si el periodo empieza después de `today` sus fechas no se tocan:
   * ya se abrió antes de cobrar (reanudar, reactivar, fin de trial) y es ese el
   * que se paga.
   */
  public async startPaidPeriod(
    subscription: Subscription,
    today: Date,
    invoice: Invoice
  ): Promise<void> {
    const alreadyOpened =
      !!subscription.currentPeriodStart &&
      subscription.currentPeriodStart > today;
    if (!alreadyOpened) {
      this.setPeriod(
        subscription,
        today,
        this.calculatePeriodEnd(today, subscription.plan)
      );
    }

    const period = await this.recordStartedPeriod(subscription);
    period.invoice = invoice;
  }

  /**
   * Se ha dado acceso sin pasar por un cobro (un administrador activa la
   * suscripción): registra su periodo en curso si aún no constaba.
   */
  public async recordGrantedPeriod(subscription: Subscription): Promise<void> {
    const { currentPeriodStart: start, currentPeriodEnd: end } = subscription;
    if (!start || !end || end <= start) return;

    const isRecorded = !!(await this.findCurrentPeriod(subscription));
    if (!isRecorded) await this.recordStartedPeriod(subscription);
  }

  /** Mueve entero el periodo de una **Suscripción Futura**, trial incluido. */
  public async movePeriod(
    subscription: Subscription,
    plan: Plan,
    start: Date
  ): Promise<void> {
    const period = await this.findCurrentPeriod(subscription);

    if (subscription.trialStart && subscription.trialEnd) {
      const trialDays = moment(subscription.trialEnd).diff(
        moment(subscription.trialStart),
        'days'
      );
      subscription.trialStart = start;
      subscription.trialEnd = this.addDays(start, trialDays);
      this.setPeriod(subscription, start, subscription.trialEnd);
    } else {
      this.setPeriod(subscription, start, this.calculatePeriodEnd(start, plan));
    }

    if (period) this.copyDates(subscription, period);
  }

  /** Pasa el periodo en curso a otro plan: mismo inicio, fin recalculado. */
  public async changePeriodPlan(
    subscription: Subscription,
    newPlan: Plan,
    now: Date
  ): Promise<void> {
    const period = await this.findCurrentPeriod(subscription);

    subscription.plan = newPlan;
    subscription.currentPeriodEnd = this.calculatePeriodEnd(
      subscription.currentPeriodStart ?? now,
      newPlan
    );
    subscription.nextBillingDate = subscription.currentPeriodEnd;

    if (!period) return;
    this.copyDates(subscription, period);
    // Si ya lo pagó una factura es dinero cobrado: estimarlo además lo
    // contaría dos veces.
    period.referencePrice = period.invoice
      ? undefined
      : this.referencePriceOf(newPlan);
  }

  /**
   * Alarga o acorta el periodo en curso. No toca el próximo cobro: el ajuste de
   * administrador fija ambas fechas por separado.
   */
  public async changePeriodEnd(
    subscription: Subscription,
    end: Date
  ): Promise<void> {
    const period = await this.findCurrentPeriod(subscription);

    subscription.currentPeriodEnd = end;
    if (period) period.periodEnd = end;
  }

  /**
   * **Radical Cancellation**: el periodo en curso acaba ahora. En una
   * Suscripción Futura, que aún no ha empezado, equivale a anularlo: nunca dio
   * acceso, así que deja de constar.
   */
  public async cutPeriod(subscription: Subscription, now: Date): Promise<void> {
    const period = await this.findCurrentPeriod(subscription);

    subscription.currentPeriodEnd = now;
    if (!period) return;

    if (period.periodStart > now) {
      this.em.remove(period);
    } else {
      period.periodEnd = now;
    }
  }

  /**
   * Los periodos de una suscripción, del más antiguo al más reciente.
   *
   * @remarks Pedidos a la vez para una lista de suscripciones se resuelven en
   * una sola consulta. Sin filtro de empresa: quien ya tiene la suscripción
   * puede ver sus periodos.
   */
  public async listPeriods(
    subscription: Subscription
  ): Promise<SubscriptionPeriod[]> {
    const periods = await subscription.periods.load({
      dataloader: true,
      filters: false,
    });
    return periods.getItems();
  }

  /** `periodCount`: cuántos periodos han empezado ya. */
  public async countStartedPeriods(
    subscription: Subscription,
    now = new Date()
  ): Promise<number> {
    const periods = await this.listPeriods(subscription);
    return periods.filter(period => period.periodStart <= now).length;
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

  /**
   * Un plan que la plataforma cobra y cuyo cobro no ha salido aún: no hay
   * acceso, así que no hay periodo que registrar.
   */
  private awaitsPayment(subscription: Subscription): boolean {
    return (
      subscription.status === SubscriptionStatus.INCOMPLETE &&
      subscription.plan.amount !== 0
    );
  }

  /**
   * Registra el periodo que la suscripción acaba de empezar, con sus fechas.
   *
   * @remarks Un alta abre el periodo y luego el cobro lo vuelve a empezar: si
   * ya hay uno que empieza ese mismo día se ajusta, no se cuenta dos veces. El
   * que siguiera en curso acaba donde empieza este.
   */
  private async recordStartedPeriod(
    subscription: Subscription
  ): Promise<SubscriptionPeriod> {
    const start = subscription.currentPeriodStart!;
    const periods = await this.findPeriods(subscription);

    const sameDay = periods.find(p =>
      moment(p.periodStart).isSame(start, 'day')
    );
    if (sameDay) {
      this.copyDates(subscription, sameDay);
      return sameDay;
    }

    for (const previous of periods) {
      if (previous.periodStart < start && previous.periodEnd > start) {
        previous.periodEnd = start;
      }
    }
    return this.createPeriod(
      subscription,
      periods.length > 0
        ? SubscriptionPeriodOrigin.RENEWAL
        : SubscriptionPeriodOrigin.SIGNUP
    );
  }

  private createPeriod(
    subscription: Subscription,
    origin: SubscriptionPeriodOrigin
  ): SubscriptionPeriod {
    const period = this.em.create(SubscriptionPeriod, {
      subscription,
      periodStart: subscription.currentPeriodStart!,
      periodEnd: subscription.currentPeriodEnd!,
      origin,
      referencePrice: this.referencePriceOf(subscription.plan),
    });
    this.em.persist(period);
    return period;
  }

  private copyDates(
    subscription: Subscription,
    period: SubscriptionPeriod
  ): void {
    period.periodStart = subscription.currentPeriodStart!;
    period.periodEnd = subscription.currentPeriodEnd!;
  }

  /** El periodo que describen ahora las fechas de la suscripción. */
  private async findCurrentPeriod(
    subscription: Subscription
  ): Promise<SubscriptionPeriod | undefined> {
    const start = subscription.currentPeriodStart?.getTime();
    if (start === undefined) return undefined;

    const periods = await this.findPeriods(subscription);
    return periods.find(p => p.periodStart?.getTime() === start);
  }

  private findPeriods(
    subscription: Subscription
  ): Promise<SubscriptionPeriod[]> {
    return this.em.find(
      SubscriptionPeriod,
      { subscription },
      {
        filters: false,
        orderBy: { periodStart: 'asc' },
      }
    );
  }

  /** **Reference Price** vigente del plan; solo los **External Plans** tienen. */
  private referencePriceOf(plan: Plan): number | undefined {
    if (plan.amount !== 0) return undefined;

    const price = Number.parseFloat(plan.metadata?.price);
    return Number.isFinite(price) && price >= 0 ? Math.round(price) : undefined;
  }
}
