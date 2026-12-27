import { Entity, Enum, Index, ManyToOne, Property } from '@mikro-orm/core';

import { BaseEntity } from './BaseEntity';
import { Invoice } from './Invoice';
import { Subscription } from './Subscription';

/** Cómo se originó un **Subscription Period**. */
export enum SubscriptionPeriodOrigin {
  SIGNUP = 'signup',
  RENEWAL = 'renewal',
  BACKDATED = 'backdated',
}

/**
 * **Subscription Period**: un tramo de acceso concedido a una suscripción (ADR
 * 0007). Solo lo escribe `SubscriptionPeriodService`.
 *
 * @remarks Un periodo que no ha empezado es un periodo programado; no lleva
 * estado propio, lo dice `periodStart`. Anularlo lo borra: así ninguna cuenta
 * ni informe tiene que acordarse de excluirlo.
 */
@Entity()
export class SubscriptionPeriod extends BaseEntity {
  @ManyToOne(() => Subscription, { deleteRule: 'cascade' })
  @Index()
  subscription!: Subscription;

  @Property({ type: 'datetime' })
  @Index()
  periodStart!: Date;

  /** Mismo instante que el inicio del siguiente cuando no hay hueco. */
  @Property({ type: 'datetime' })
  periodEnd!: Date;

  /**
   * Fin que recupera si se anula lo programado tras un **Trim**: el que tenía,
   * con los días que se le hayan añadido después. Si tras el recorte se ha
   * fijado otro fin, es ese. Sin valor ⇒ no está recortado.
   */
  @Property({ type: 'datetime', nullable: true })
  originalEnd?: Date;

  @Enum(() => SubscriptionPeriodOrigin)
  origin!: SubscriptionPeriodOrigin;

  /**
   * **Reference Price** en céntimos vigente al concederlo. Solo en **External
   * Plans**, y es una estimación, nunca dinero cobrado.
   *
   * @remarks El tipo no admite `null`: con la unión, MikroORM pierde el tipo
   * en ejecución y devuelve el `bigint` de la columna sin convertir a número.
   */
  @Property({ type: 'bigint', nullable: true })
  referencePrice?: number;

  /** Factura que lo pagó. Solo en planes cobrados por la plataforma. */
  @ManyToOne(() => Invoice, { nullable: true })
  invoice?: Invoice;
}
