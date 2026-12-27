import {
  Subscription,
  SubscriptionClosingReason,
  SubscriptionStatus,
} from '../entities/Subscription';

import { inBusinessZone } from './business-time.util';
import { isExternalPlan } from './plan.util';

/**
 * Qué significa asignar un plan en una fecha, dada la última suscripción del
 * miembro a ese mismo plan (ADR 0007, decisión 2). X es el fin de su periodo.
 *
 * - `renewal`:  empieza en X ⇒ **Renewal** de esa misma suscripción.
 * - `new`:      otra suscripción, que empieza en `start`.
 * - `overlap`:  antes de X con la suscripción vigente: un **Trim**, si se confirma.
 * - `rewrites`: antes de X con la suscripción **Lapsed**: días ya disfrutados.
 */
export type StartOutcome =
  | { kind: 'renewal'; subscription: Subscription }
  | { kind: 'new'; start: Date }
  | { kind: 'overlap'; subscription: Subscription }
  | { kind: 'rewrites'; subscription: Subscription };

/** ¿Da acceso, o lo dará al empezar? Solo mira el estado. */
export function isOpen(subscription: Pick<Subscription, 'status'>): boolean {
  return (
    subscription.status === SubscriptionStatus.ACTIVE ||
    subscription.status === SubscriptionStatus.TRIALING
  );
}

/**
 * ¿Sigue vigente una suscripción que ya empezó? Un **External Plan** deja de
 * estarlo al acabar su periodo, aunque el cron aún no la haya cerrado; un plan
 * que la plataforma cobra sigue en pie mientras se intenta su cobro.
 */
export function isStillLive(subscription: Subscription, now: Date): boolean {
  if (!isOpen(subscription)) return false;

  return !isExternalPlan(subscription.plan) || !isPeriodOver(subscription, now);
}

/**
 * ¿Está aún por empezar? Mira el instante, no el día: un bono que releva a otro
 * puede empezar más tarde hoy mismo.
 */
export function hasNotStarted(subscription: Subscription, now: Date): boolean {
  const { currentPeriodStart: start } = subscription;
  return !!start && start > now;
}

/** ¿Es una suscripción a un plan que se puede renovar? Nunca un **Session Pack**. */
export function isRenewable(subscription: Subscription): boolean {
  const { creditsTotal, plan } = subscription;
  return (creditsTotal ?? plan.sessionCount ?? null) === null;
}

function isPeriodOver(subscription: Subscription, now: Date): boolean {
  const { currentPeriodEnd: end } = subscription;
  return !!end && end <= now;
}

/** Cerrada ⇒ `CANCELED` o periodo ya vencido (ver ADR 0004). */
export function isClosed(subscription: Subscription, now: Date): boolean {
  return (
    subscription.status === SubscriptionStatus.CANCELED ||
    isPeriodOver(subscription, now)
  );
}

/**
 * ¿Terminó por acabarse su periodo? Una cortada por un administrador no cuenta:
 * volver tras ella es siempre una suscripción nueva (decisión 5).
 */
function isLapsed(subscription: Subscription, now: Date): boolean {
  return subscription.status === SubscriptionStatus.CANCELED
    ? subscription.closingReason === SubscriptionClosingReason.EXPIRED
    : isPeriodOver(subscription, now);
}

/**
 * La suscripción cuyo fin de periodo es X: la vigente o, si no la hay, la que
 * acabó más tarde.
 *
 * @param started - Suscripciones al plan que ya han empezado, sin anuladas.
 */
export function selectLastSubscription(
  started: Subscription[],
  now: Date
): Subscription | undefined {
  const endOf = (s: Subscription) => s.currentPeriodEnd?.getTime() ?? 0;
  const latestFirst = [...started].sort((a, b) => endOf(b) - endOf(a));

  return latestFirst.find(s => isStillLive(s, now)) ?? latestFirst[0];
}

/**
 * ¿Puede un **Trim** empezar el siguiente periodo ese día? Los días ya
 * disfrutados no se reescriben, y nunca se recorta un plan que la plataforma
 * cobra.
 */
export function mayTrimAt(
  requested: Date,
  current: Subscription,
  now: Date
): boolean {
  return (
    isExternalPlan(current.plan) &&
    !inBusinessZone(requested).isBefore(now, 'day')
  );
}

/** ¿Le quedaría al periodo en curso al menos un día si acabara en `end`? */
export function leavesCurrentPeriod(
  end: Date,
  { currentPeriodStart: start }: Subscription
): boolean {
  return !start || inBusinessZone(end).isAfter(start, 'day');
}

/**
 * Clasifica la fecha de inicio pedida contra la última suscripción al plan.
 *
 * @remarks Compara por día, pero lo que empieza en X empieza en el mismo
 * instante en que acaba el periodo anterior: ni hueco ni solape.
 *
 * @param requested - Inicio pedido, a las 00:00 de su día.
 * @param last - Última suscripción al plan, con su periodo en curso al día.
 * @param lastEnd - X. Con un **Trim** que aún se puede deshacer es el fin
 *   original, no el recortado.
 */
export function classifyStart(
  requested: Date,
  last: Subscription | undefined,
  now: Date,
  lastEnd = last?.currentPeriodEnd
): StartOutcome {
  const startsOnItsOwn: StartOutcome = { kind: 'new', start: requested };
  if (!last || !lastEnd) return startsOnItsOwn;

  const live = isStillLive(last, now);
  if (!isExternalPlan(last.plan)) {
    return live ? { kind: 'overlap', subscription: last } : startsOnItsOwn;
  }
  if (!live && !isLapsed(last, now)) return startsOnItsOwn;

  if (inBusinessZone(requested).isAfter(lastEnd, 'day')) return startsOnItsOwn;
  if (inBusinessZone(requested).isBefore(lastEnd, 'day')) {
    return { kind: live ? 'overlap' : 'rewrites', subscription: last };
  }
  return isRenewable(last)
    ? { kind: 'renewal', subscription: last }
    : { kind: 'new', start: lastEnd };
}
