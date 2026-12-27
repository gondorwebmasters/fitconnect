import crypto from 'node:crypto';

import { EntityManager } from '@mikro-orm/core';

import { addBusinessTime } from '../utils/business-time.util';

import { PaymentProcessor } from './payment-processor.interface';

export abstract class BaseService {
  protected readonly em: EntityManager;
  protected readonly paymentProcessor?: PaymentProcessor;

  constructor(em: EntityManager, paymentProcessor?: PaymentProcessor) {
    this.em = em;
    this.paymentProcessor = paymentProcessor;
  }

  /**
   * Genera una clave de idempotencia determinista para evitar operaciones duplicadas.
   * Útil tanto para la BD (locks optimistas) como para pasarelas externas.
   */
  protected generateIdempotencyKey(...parts: string[]): string {
    return crypto
      .createHash('sha256')
      .update(parts.join(':'))
      .digest('hex')
      .slice(0, 64);
  }

  /** Añade días a una fecha, en la zona horaria de los gimnasios. */
  protected addDays(date: Date, days: number): Date {
    return addBusinessTime(date, { days });
  }

  /**
   * Añade meses a una fecha, en la zona horaria de los gimnasios. Un día que no
   * existe en el mes de destino pasa al siguiente.
   */
  protected addMonths(date: Date, months: number): Date {
    return addBusinessTime(date, { months });
  }

  /** Añade años a una fecha, en la zona horaria de los gimnasios. */
  protected addYears(date: Date, years: number): Date {
    return addBusinessTime(date, { years });
  }

  /**
   * Manejo genérico de errores de la capa de infraestructura.
   * Loguea y relanza para que el servicio concreto decida qué hacer.
   */
  protected handleProcessorError(error: any): never {
    console.error('[PaymentProcessor error]', error?.message ?? error);
    throw error;
  }
}
