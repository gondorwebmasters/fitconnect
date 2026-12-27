import {
  Collection,
  Entity,
  Enum,
  Filter,
  Index,
  ManyToOne,
  OneToMany,
  Property,
} from '@mikro-orm/core';

import { BaseEntity } from './BaseEntity';
import { Company } from './Company';
import { Customer } from './Customer';
import { Invoice } from './Invoice';
import { PaymentMethod } from './PaymentMethod';
import { Plan } from './Plan';
import { SubscriptionPeriod } from './SubscriptionPeriod';
import { Transaction } from './Transaction';
import { User } from './User';

export enum SubscriptionStatus {
  INCOMPLETE = 'incomplete',
  INCOMPLETE_EXPIRED = 'incomplete_expired',
  TRIALING = 'trialing',
  ACTIVE = 'active',
  PAST_DUE = 'past_due',
  CANCELED = 'canceled',
  UNPAID = 'unpaid',
  PAUSED = 'paused',
}

/**
 * Por qué terminó una suscripción. Solo la tienen las `CANCELED`; al reabrirla
 * se borra. Ver ADR 0007.
 *
 * - EXPIRED:              acabó su periodo y nadie la renovó (**Lapsed**). Es la
 *                         única que se puede renovar.
 * - RADICAL_CANCELLATION: un administrador la cortó antes de tiempo.
 * - ANNULLED:             una **Suscripción Futura** anulada: nunca dio acceso.
 */
export enum SubscriptionClosingReason {
  EXPIRED = 'expired',
  RADICAL_CANCELLATION = 'radical_cancellation',
  ANNULLED = 'annulled',
}

/**
 * Estado de acceso derivado (no persistido) de un miembro respecto a su
 * suscripción en la empresa activa. Se calcula en cada login/getMe y alimenta
 * el banner informativo de la app. Ver `subscriptionState` en CONTEXT.md.
 *
 * - ACTIVE:    tiene una suscripción vigente ahora mismo.
 * - SCHEDULED: no tiene vigente, pero sí una futura (Suscripción Futura) que aún no ha empezado.
 * - EXPIRED:   tuvo suscripción y ya no tiene ninguna vigente ni futura.
 * - NONE:      nunca ha tenido suscripción.
 */
export enum SubscriptionAccessState {
  ACTIVE = 'ACTIVE',
  SCHEDULED = 'SCHEDULED',
  EXPIRED = 'EXPIRED',
  NONE = 'NONE',
}

/** Días que faltan hasta `end`, redondeados hacia arriba. */
export function daysUntil(end: Date | undefined): number | null {
  if (!end) return null;
  const diff = end.getTime() - Date.now();
  return Math.ceil(diff / (1000 * 60 * 60 * 24));
}

@Entity()
@Filter({
  name: 'companyContext',
  cond: args => (args.companyId ? { company: args.companyId } : {}),
  default: true,
})
export class Subscription extends BaseEntity {
  @ManyToOne(() => User, { deleteRule: 'cascade' })
  @Index()
  user!: User;

  /**
   * Relación al perfil de facturación del usuario.
   */
  @ManyToOne(() => Customer)
  customer!: Customer;

  @ManyToOne(() => Plan)
  plan!: Plan;

  @ManyToOne(() => PaymentMethod, { nullable: true })
  defaultPaymentMethod?: PaymentMethod;

  @OneToMany(() => Transaction, transaction => transaction.subscription)
  transactions = new Collection<Transaction>(this);

  @Enum(() => SubscriptionStatus)
  @Index()
  status!: SubscriptionStatus;

  @Property({ type: 'datetime', nullable: true })
  currentPeriodStart?: Date;

  @Property({ type: 'datetime', nullable: true })
  @Index()
  currentPeriodEnd?: Date;

  @Property({ type: 'datetime', nullable: true })
  trialStart?: Date;

  @Property({ type: 'datetime', nullable: true })
  trialEnd?: Date;

  @Property({ type: 'datetime', nullable: true })
  canceledAt?: Date;

  @Property({ type: 'boolean', nullable: true })
  cancelAtPeriodEnd?: boolean;

  @Property({ type: 'datetime', nullable: true })
  endedAt?: Date;

  /** Por qué terminó; sin valor mientras no esté `CANCELED`. */
  @Enum({ items: () => SubscriptionClosingReason, nullable: true })
  closingReason?: SubscriptionClosingReason;

  @Property({ type: 'bigint', nullable: true })
  quantity?: number;

  /**
   * Fecha en que se debe ejecutar el próximo cobro.
   * El CRON de billing filtra por este campo cada día.
   */
  @Property({ type: 'datetime', nullable: true })
  @Index()
  nextBillingDate?: Date;

  /**
   * Contador de intentos de cobro fallidos consecutivos.
   * Se resetea a 0 cuando un cobro tiene éxito.
   * La lógica de dunning usa este valor para decidir reintentos o cancelación.
   */
  @Property({ type: 'smallint', default: 0 })
  failedPaymentAttempts: number = 0;

  /**
   * Snapshot de `plan.sessionCount` en el momento de crear la suscripción.
   * null ⇒ créditos ilimitados. Editar el plan después no lo altera.
   * Ver CONTEXT.md → Session Credit.
   */
  @Property({ type: 'smallint', nullable: true })
  creditsTotal?: number | null;

  /** Session Credits consumidos. Nunca negativo. */
  @Property({ type: 'smallint', default: 0 })
  creditsUsed: number = 0;

  @Property({ type: 'json', nullable: true })
  metadata?: Record<string, any>;

  @ManyToOne(() => Company, { nullable: true })
  @Index()
  company: Company;

  @OneToMany(() => Invoice, invoice => invoice.subscription)
  invoices = new Collection<Invoice>(this);

  /** Sus **Subscription Periods**. Los escribe `SubscriptionPeriodService`. */
  @OneToMany(() => SubscriptionPeriod, period => period.subscription, {
    orderBy: { periodStart: 'asc' },
  })
  periods = new Collection<SubscriptionPeriod>(this);

  get isActive(): boolean {
    return [SubscriptionStatus.ACTIVE, SubscriptionStatus.TRIALING].includes(
      this.status
    );
  }

  get isInTrial(): boolean {
    return this.status === SubscriptionStatus.TRIALING;
  }

  get isPastDue(): boolean {
    return this.status === SubscriptionStatus.PAST_DUE;
  }

  /**
   * Créditos restantes (derivado, no persistido): creditsTotal − creditsUsed.
   * null ⇒ ilimitado. No se recorta a 0: creditsUsed > creditsTotal es un
   * estado inválido que las rutas de consumo/ajuste deben impedir, no ocultar.
   */
  get remainingCredits(): number | null {
    if (this.creditsTotal === null || this.creditsTotal === undefined) {
      return null;
    }
    return this.creditsTotal - (this.creditsUsed ?? 0);
  }

  get daysUntilRenewal(): number | null {
    return daysUntil(this.currentPeriodEnd);
  }
}
