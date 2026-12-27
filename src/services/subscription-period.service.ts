import { RequiredEntityData } from '@mikro-orm/core';

import { Invoice } from '../entities/Invoice';
import { Plan, PlanInterval } from '../entities/Plan';
import { Subscription, SubscriptionStatus } from '../entities/Subscription';
import {
  SubscriptionPeriod,
  SubscriptionPeriodOrigin,
} from '../entities/SubscriptionPeriod';
import { inBusinessZone } from '../utils/business-time.util';
import { isExternalPlan } from '../utils/plan.util';

import { BaseService } from './base.service';

/** Datos de una suscripción nueva; las fechas de periodo las pone el dueño. */
type NewSubscriptionData = Omit<
  RequiredEntityData<Subscription>,
  'currentPeriodStart' | 'currentPeriodEnd' | 'nextBillingDate'
>;

/** Fechas de un periodo. */
export interface PeriodDates {
  start?: Date;
  end?: Date;
}

/** Los periodos que siguen al que dicen las fechas de la suscripción. */
function periodsAfterCurrent(
  subscription: Subscription,
  periods: SubscriptionPeriod[]
): SubscriptionPeriod[] {
  const { currentPeriodStart: start } = subscription;
  return start ? periods.filter(p => p.periodStart > start) : [];
}

/**
 * El periodo programado que ya ha empezado pero que el cron aún no ha pasado a
 * las fechas de la suscripción, si lo hay.
 */
function startedButNotPromoted(
  subscription: Subscription,
  periods: SubscriptionPeriod[],
  now: Date
): SubscriptionPeriod | undefined {
  const { currentPeriodEnd: end, status } = subscription;
  if (status === SubscriptionStatus.CANCELED || !end || end > now) {
    return undefined;
  }
  return periodsAfterCurrent(subscription, periods)
    .filter(p => p.periodStart <= now)
    .at(-1);
}

/** Los periodos ya cargados con la suscripción; vacío si no se pidieron. */
function loadedPeriods(subscription: Subscription): SubscriptionPeriod[] {
  return subscription.periods?.isInitialized()
    ? subscription.periods.getItems()
    : [];
}

/**
 * Hasta cuándo da acceso una suscripción, con el periodo programado incluido.
 *
 * @remarks Necesita `periods` populado; sin él responde con el fin del periodo
 * en curso.
 */
export function accessEndOf(subscription: Subscription): Date | null {
  const next = periodsAfterCurrent(
    subscription,
    loadedPeriods(subscription)
  ).at(-1);
  return (
    next?.periodEnd ??
    subscription.currentPeriodEnd ??
    subscription.trialEnd ??
    null
  );
}

/** Cuándo empezó el periodo en curso. Necesita `periods` populado. */
export function currentPeriodStartOf(
  subscription: Subscription,
  now = new Date()
): Date | null {
  const started = startedButNotPromoted(
    subscription,
    loadedPeriods(subscription),
    now
  );
  return (
    started?.periodStart ??
    subscription.currentPeriodStart ??
    subscription.trialStart ??
    null
  );
}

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
      const isBackdated = inBusinessZone(start).isBefore(
        inBusinessZone(),
        'day'
      );
      this.createPeriod(
        subscription,
        isBackdated
          ? SubscriptionPeriodOrigin.BACKDATED
          : SubscriptionPeriodOrigin.SIGNUP,
        start,
        end
      );
    }
    return subscription;
  }

  /** Empieza en `start` un periodo completo del plan de la suscripción. */
  public async startPeriod(
    subscription: Subscription,
    start: Date
  ): Promise<void> {
    const wasTrimmed = !!(await this.findTrimmedPeriod(subscription, start));
    this.setPeriod(
      subscription,
      start,
      this.calculatePeriodEnd(start, subscription.plan)
    );
    if (!this.awaitsPayment(subscription)) {
      const period = await this.recordStartedPeriod(subscription);
      period.originalEnd = wasTrimmed ? period.periodEnd : undefined;
      await this.realignScheduledPeriod(subscription);
    }
  }

  /**
   * Reanuda una suscripción en pausa: un acceso completo desde `now`. En un
   * **External Plan** es el mismo periodo, que se alarga: nadie ha concedido
   * otro, ni hay otro **Reference Price** que estimar.
   */
  public async resumePeriod(
    subscription: Subscription,
    now: Date
  ): Promise<void> {
    const period = isExternalPlan(subscription.plan)
      ? await this.findCurrentPeriod(subscription)
      : undefined;
    if (!period) return this.startPeriod(subscription, now);

    const wasTrimmed = !!(await this.findTrimmedPeriod(subscription, now));
    this.setPeriod(
      subscription,
      now,
      this.calculatePeriodEnd(now, subscription.plan)
    );
    period.periodEnd = subscription.currentPeriodEnd!;
    period.originalEnd = wasTrimmed ? period.periodEnd : undefined;
    await this.realignScheduledPeriod(subscription);
  }

  /**
   * **Renewal**: añade el periodo que sigue al último, desde el mismo instante
   * en que ese acaba. Si ya ha llegado pasa a ser el periodo en curso; si no,
   * queda programado y las fechas de la suscripción no cambian.
   */
  public renew(subscription: Subscription, now: Date): SubscriptionPeriod {
    const start = subscription.currentPeriodEnd!;
    const end = this.calculatePeriodEnd(start, subscription.plan);

    if (start <= now) this.setPeriod(subscription, start, end);

    return this.createPeriod(
      subscription,
      SubscriptionPeriodOrigin.RENEWAL,
      start,
      end
    );
  }

  /**
   * Si el periodo programado ya ha empezado, pasa a ser el periodo en curso.
   *
   * @remarks Lo hace el cron, pero hasta que pase las fechas de la suscripción
   * siguen siendo las del periodo anterior: toda operación que las lea para
   * escribir debe llamar antes aquí.
   *
   * @returns Si había un periodo que empezar.
   */
  public async startScheduledPeriod(
    subscription: Subscription,
    now: Date
  ): Promise<boolean> {
    const { currentPeriodEnd: end } = subscription;
    if (!end || end > now) return false;

    const started = startedButNotPromoted(
      subscription,
      await this.findPeriods(subscription),
      now
    );
    if (!started) return false;

    this.setPeriod(subscription, started.periodStart, started.periodEnd);
    return true;
  }

  /**
   * Anula el periodo programado: nunca dio acceso, así que deja de constar.
   *
   * @remarks Si lo que lo programó fue un **Trim**, el periodo en curso sigue
   * recortado: ver `restoreOriginalEnd`.
   *
   * @returns Si había alguno; uno que ya ha empezado no lo es.
   */
  public async discardScheduledPeriod(
    subscription: Subscription,
    now: Date
  ): Promise<boolean> {
    const scheduled = await this.findScheduledPeriods(subscription, now);
    for (const period of scheduled) this.em.remove(period);

    return scheduled.length > 0;
  }

  /** ¿Tiene un periodo programado que aún no ha empezado? */
  public async hasScheduledPeriod(
    subscription: Subscription,
    now: Date
  ): Promise<boolean> {
    return (await this.findScheduledPeriods(subscription, now)).length > 0;
  }

  /**
   * **Trim**: el periodo en curso acaba en `end`, antes de lo previsto, y
   * recuerda su fin original mientras lo que le sigue se pueda anular.
   */
  public async trimPeriod(
    subscription: Subscription,
    end: Date
  ): Promise<void> {
    const period =
      (await this.findCurrentPeriod(subscription)) ??
      (await this.recordStartedPeriod(subscription));

    period.originalEnd = subscription.currentPeriodEnd;
    this.setCurrentEnd(subscription, period, end);
  }

  /**
   * Fin del periodo en curso sin contar un **Trim** que aún se puede deshacer:
   * el que tendría si se anulara lo programado.
   */
  public async getUntrimmedEnd(
    subscription: Subscription,
    now: Date
  ): Promise<Date | undefined> {
    const trimmed = await this.findTrimmedPeriod(subscription, now);
    return trimmed?.originalEnd ?? subscription.currentPeriodEnd;
  }

  /**
   * Deshace el **Trim** del periodo en curso, si lo hay: vuelve a acabar cuando
   * iba a hacerlo. Se llama al anular lo que lo recortó, que en un **Session
   * Pack** es otra suscripción.
   *
   * @returns Si estaba recortado.
   */
  public async restoreOriginalEnd(
    subscription: Subscription,
    now: Date
  ): Promise<boolean> {
    const trimmed = await this.findTrimmedPeriod(subscription, now);
    if (!trimmed) return false;

    this.setCurrentEnd(subscription, trimmed, trimmed.originalEnd!);
    trimmed.originalEnd = undefined;
    return true;
  }

  /**
   * El periodo programado: el de una **Renewal** que aún no ha empezado.
   *
   * @remarks El de una **Suscripción Futura** no lo es: es su propio periodo y
   * ya lo dicen sus fechas.
   */
  public async getScheduledPeriod(
    subscription: Subscription,
    now = new Date()
  ): Promise<SubscriptionPeriod | null> {
    const next = periodsAfterCurrent(
      subscription,
      await this.listPeriods(subscription)
    ).at(-1);
    return next && next.periodStart > now ? next : null;
  }

  /**
   * Fechas del periodo en curso para mostrarlas: correctas también entre el
   * cambio de periodo y el siguiente paso del cron.
   */
  public async getCurrentPeriodDates(
    subscription: Subscription,
    now = new Date()
  ): Promise<PeriodDates> {
    const stored = {
      start: subscription.currentPeriodStart,
      end: subscription.currentPeriodEnd,
    };
    const mayBeStale = subscription.isActive && stored.end && stored.end <= now;
    if (!mayBeStale) return stored;

    const started = startedButNotPromoted(
      subscription,
      await this.listPeriods(subscription),
      now
    );
    return started
      ? { start: started.periodStart, end: started.periodEnd }
      : stored;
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
      const trialDays = inBusinessZone(subscription.trialEnd).diff(
        inBusinessZone(subscription.trialStart),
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

  /**
   * Pasa el periodo en curso a otro plan: mismo inicio, fin recalculado. El
   * programado le sigue, salvo que la plataforma cobre el plan nuevo: ahí el
   * siguiente periodo lo abre un cobro.
   *
   * @returns Hasta cuándo queda dando acceso, con el programado incluido.
   */
  public async changePeriodPlan(
    subscription: Subscription,
    newPlan: Plan,
    now: Date
  ): Promise<Date> {
    const period = await this.findCurrentPeriod(subscription);
    const wasTrimmed = !!(await this.findTrimmedPeriod(subscription, now));

    subscription.plan = newPlan;
    subscription.currentPeriodEnd = this.calculatePeriodEnd(
      subscription.currentPeriodStart ?? now,
      newPlan
    );
    subscription.nextBillingDate = subscription.currentPeriodEnd;

    if (period) {
      period.periodEnd = subscription.currentPeriodEnd;
      // El fin se ha recalculado entero: anular lo programado no trae de vuelta
      // el del plan anterior.
      period.originalEnd =
        wasTrimmed && isExternalPlan(newPlan) ? period.periodEnd : undefined;
      // Si ya lo pagó una factura es dinero cobrado: estimarlo además lo
      // contaría dos veces.
      period.referencePrice = period.invoice
        ? undefined
        : this.referencePriceOf(newPlan);
    }

    const next = await this.realignScheduledPeriod(subscription);
    if (!next) return subscription.currentPeriodEnd;
    if (!isExternalPlan(newPlan)) {
      this.em.remove(next);
      return subscription.currentPeriodEnd;
    }
    next.referencePrice = this.referencePriceOf(newPlan);
    return next.periodEnd;
  }

  /**
   * Regala días al periodo en curso. Un **Trim** se mantiene: los días se suman
   * también a su fin original, y no se pierden si se anula lo programado.
   */
  public async extendPeriod(
    subscription: Subscription,
    days: number,
    now: Date
  ): Promise<void> {
    const trimmed = await this.findTrimmedPeriod(subscription, now);
    const originalEnd = trimmed?.originalEnd;

    await this.changePeriodEnd(
      subscription,
      this.addDays(subscription.currentPeriodEnd ?? now, days),
      now
    );
    if (trimmed && originalEnd) {
      trimmed.originalEnd = this.addDays(originalEnd, days);
    }
  }

  /**
   * Fija el fin del periodo en curso; el programado se desplaza entero, para
   * seguir empezando donde este acaba. Es el que se conserva si después se anula
   * lo programado, aunque el periodo estuviera recortado. No toca el próximo
   * cobro: el ajuste de administrador fija ambas fechas por separado.
   */
  public async changePeriodEnd(
    subscription: Subscription,
    end: Date,
    now: Date
  ): Promise<void> {
    const period = await this.findCurrentPeriod(subscription);
    const wasTrimmed = !!(await this.findTrimmedPeriod(subscription, now));

    subscription.currentPeriodEnd = end;
    if (period) {
      period.periodEnd = end;
      period.originalEnd = wasTrimmed ? end : undefined;
    }
    await this.realignScheduledPeriod(subscription);
  }

  /**
   * **Radical Cancellation**: el periodo en curso acaba ahora. El que aún no ha
   * empezado —el programado, o el de una Suscripción Futura— se anula: nunca
   * dio acceso, así que deja de constar.
   */
  public async cutPeriod(subscription: Subscription, now: Date): Promise<void> {
    const current = await this.findCurrentPeriod(subscription);
    const periods = await this.findPeriods(subscription);

    subscription.currentPeriodEnd = now;
    for (const period of periods) {
      if (period.periodStart > now) {
        this.em.remove(period);
      } else if (period === current) {
        period.periodEnd = now;
        period.originalEnd = undefined;
      }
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

  /** Otro fin para el periodo en curso, que sigue empezando cuando empezó. */
  private setCurrentEnd(
    subscription: Subscription,
    period: SubscriptionPeriod,
    end: Date
  ): void {
    this.setPeriod(subscription, subscription.currentPeriodStart!, end);
    period.periodEnd = end;
  }

  /**
   * Un plan que la plataforma cobra y cuyo cobro no ha salido aún: no hay
   * acceso, así que no hay periodo que registrar.
   */
  private awaitsPayment(subscription: Subscription): boolean {
    return (
      subscription.status === SubscriptionStatus.INCOMPLETE &&
      !isExternalPlan(subscription.plan)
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
      inBusinessZone(p.periodStart).isSame(start, 'day')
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
        : SubscriptionPeriodOrigin.SIGNUP,
      start,
      subscription.currentPeriodEnd!
    );
  }

  /**
   * El periodo en curso ha cambiado de fin: el programado vuelve a empezar justo
   * donde acaba, con su duración completa.
   *
   * @returns El programado, si lo hay.
   */
  private async realignScheduledPeriod(
    subscription: Subscription
  ): Promise<SubscriptionPeriod | undefined> {
    const periods = await this.findPeriods(subscription);
    const next = periodsAfterCurrent(subscription, periods).at(-1);
    if (!next) return undefined;

    next.periodStart = subscription.currentPeriodEnd!;
    next.periodEnd = this.calculatePeriodEnd(
      next.periodStart,
      subscription.plan
    );
    return next;
  }

  private createPeriod(
    subscription: Subscription,
    origin: SubscriptionPeriodOrigin,
    start: Date,
    end: Date
  ): SubscriptionPeriod {
    const period = this.em.create(SubscriptionPeriod, {
      subscription,
      periodStart: start,
      periodEnd: end,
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

  /**
   * El periodo que describen ahora las fechas de la suscripción.
   *
   * @remarks Empieza cuando ellas, salvo tras reanudar un **External Plan**: el
   * acceso vuelve a contar desde ese día, dentro del mismo periodo.
   */
  private async findCurrentPeriod(
    subscription: Subscription
  ): Promise<SubscriptionPeriod | undefined> {
    const { currentPeriodStart: start } = subscription;
    if (!start) return undefined;

    const periods = await this.findPeriods(subscription);
    return (
      periods.find(p => p.periodStart?.getTime() === start.getTime()) ??
      periods.filter(p => p.periodStart < start && p.periodEnd > start).at(-1)
    );
  }

  /** El periodo en curso, si está recortado y el recorte aún no ha llegado. */
  private async findTrimmedPeriod(
    subscription: Subscription,
    now: Date
  ): Promise<SubscriptionPeriod | undefined> {
    const { currentPeriodEnd: end } = subscription;
    if (!end || end <= now) return undefined;

    const period = await this.findCurrentPeriod(subscription);
    return period?.originalEnd ? period : undefined;
  }

  private async findScheduledPeriods(
    subscription: Subscription,
    now: Date
  ): Promise<SubscriptionPeriod[]> {
    const periods = await this.findPeriods(subscription);
    return periodsAfterCurrent(subscription, periods).filter(
      p => p.periodStart > now
    );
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
    if (!isExternalPlan(plan)) return undefined;

    const price = Number.parseFloat(plan.metadata?.price);
    return Number.isFinite(price) && price >= 0 ? Math.round(price) : undefined;
  }
}
