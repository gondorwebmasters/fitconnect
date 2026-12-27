import {
  EntityManager,
  FilterQuery,
  LockMode,
  QueryOrder,
} from '@mikro-orm/core';

import { Company } from '../entities/Company';
import { Customer } from '../entities/Customer';
import { Invoice } from '../entities/Invoice';
import { PaymentMethod, PaymentMethodStatus } from '../entities/PaymentMethod';
import { Plan } from '../entities/Plan';
import {
  Subscription,
  SubscriptionClosingReason,
  SubscriptionStatus,
} from '../entities/Subscription';
import { User } from '../entities/User';
import {
  CurrentUser,
  EmailConfig,
  ServiceResponse,
} from '../types/common.type';
import {
  inBusinessZone,
  startOfBusinessDay,
} from '../utils/business-time.util';
import {
  BadRequestError,
  ConflictError,
  createServiceResponse,
  ForbiddenError,
  InternalServerError,
  NotFoundError,
  BAD_REQUEST_ERRORS,
  CONFLICT_ERRORS,
  INTERNAL_ERRORS,
  UnauthorizedError,
} from '../utils/errors.util';
import { hasPermissions, plansPermissions } from '../utils/permissions';
import { isExternalPlan } from '../utils/plan.util';
import {
  classifyStart,
  hasNotStarted,
  isClosed,
  isOpen,
  isRenewable,
  isStillLive,
  leavesCurrentPeriod,
  mayTrimAt,
  selectLastSubscription,
} from '../utils/subscription-start.util';
import { sendSubscriptionExpiryWarning } from '../utils/templates.util';

import { BaseService } from './base.service';
import { CustomerService } from './customer.service';
import { EmailService } from './email.service';
import {
  EntitlementService,
  isFutureSubscription,
  selectReportedSubscription,
} from './entitlement.service';
import { InvoiceService } from './invoice.service';
import { NotificationService } from './notification.service';
import { PaymentProcessor } from './payment-processor.interface';
import { PermissionService } from './permission.service';
import {
  accessEndOf,
  PeriodDates,
  SubscriptionPeriodService,
} from './subscription-period.service';
import { TransactionService } from './transaction.service';

/**
 * Las que se cierran al acabar su periodo, en vez de renovarse solas. Lo usan
 * el cierre y el aviso previo: no se avisa de un fin que no va a llegar.
 *
 * @remarks Un plan global (sin empresa) es el que da a un gimnasio sus permisos
 * de administración, y solo cuentan mientras esa suscripción esté activa:
 * cerrarla sin que nadie lo haya pedido dejaría al gimnasio sin administrador.
 */
const ENDS_WITH_ITS_PERIOD = {
  $or: [
    { cancelAtPeriodEnd: true },
    { plan: { amount: 0, company: { $ne: null } } },
  ],
};

// ─────────────────────────────────────────────
// TIPOS DE ENTRADA
// ─────────────────────────────────────────────

interface CreateSubscriptionInput {
  userId: string;
  planId: string;
  paymentMethodId?: string;
  trialPeriodDays?: number;
  quantity?: number;
  metadata?: Record<string, any>;
  companyId: string;
  startDate?: string | Date;
  /** El administrador acepta el **Trim** que supone empezar antes de X. */
  confirmTrim?: boolean;
}

/** Las fechas del miembro en un plan: hasta cuándo dura lo suyo y qué le sigue. */
interface MemberDates {
  subscription: Subscription;
  end: Date;
  next?: PeriodDates;
}

/** Resultado de asignar un plan. */
interface Assignment {
  response: ServiceResponse;
  /** Fechas que hay que contar al miembro: las cambia o las deshace un Trim. */
  redated?: MemberDates;
}

interface UpdateSubscriptionInput {
  subscriptionId: string;
  planId?: string;
  quantity?: number;
  paymentMethodId?: string;
  metadata?: Record<string, any>;
}

interface CancelSubscriptionInput {
  subscriptionId: string;
  cancelAtPeriodEnd?: boolean;
  cancellationReason?: string;
}

/** Quién pide la operación y si actúa como administrador. */
export interface SubscriptionRequester {
  id: string;
  isAdmin: boolean;
}

/** Quién asigna un plan, con sus permisos en la empresa en la que opera. */
export type AssignmentRequester = Pick<
  CurrentUser,
  'id' | 'activeCompanyId' | 'permissionNames' | 'isSuperAdmin'
>;

interface RadicalCancelSubscriptionInput {
  subscriptionId: string;
  reason: string;
}

interface AdjustSessionCreditsInput {
  subscriptionId: string;
  delta: number;
  reason: string;
}

/**
 * Input para el cambio de plan con prorrateo.
 * upgrade = cobra la diferencia ahora.
 * downgrade = acredita los días restantes al siguiente período.
 */
interface ChangePlanInput {
  subscriptionId: string;
  newPlanId: string;
  /** Si true cobra/acredita la diferencia proporcional de inmediato */
  prorate?: boolean;
}

/**
 * Input para operaciones administrativas sobre una suscripción.
 */
interface AdminOverrideInput {
  subscriptionId: string;
  /** Nuevo estado a forzar */
  status?: SubscriptionStatus;
  /** Nueva fecha de fin de período (extiende o acorta el período actual) */
  currentPeriodEnd?: Date;
  /** Fecha del próximo cobro */
  nextBillingDate?: Date;
  /** Resetea el contador de intentos fallidos */
  resetFailedAttempts?: boolean;
  /** Razón del cambio (queda en metadata.admin_history) */
  reason: string;
  /** ID del admin que realiza la operación */
  adminId: string;
}

// ─────────────────────────────────────────────
// CONFIGURACIÓN DE DUNNING
// ─────────────────────────────────────────────

const DUNNING_CONFIG = {
  /** Número máximo de intentos antes de marcar como PAST_DUE */
  maxAttempts: 3,
  /** Días entre reintentos [intento 1, intento 2, intento 3] */
  retryIntervalDays: [3, 5, 7],
};

// ─────────────────────────────────────────────
// SERVICIO
// ─────────────────────────────────────────────

/**
 * SubscriptionService
 *
 * Gestiona el ciclo de vida completo de las suscripciones.
 *
 * Crear y cambiar de plan son dos operaciones distintas y explícitas (ADR 0006,
 * decisión 9): `createSubscription` **siempre añade** una suscripción al
 * **Entitlement** del miembro —una vigente a otro plan se queda donde está— y
 * `changePlan` migra la suscripción que se le nombre. El backend ya no infiere
 * un cambio de plan a partir de "otro plan, inicio hoy".
 *
 * El único límite es que nunca coexistan dos suscripciones vigentes al **mismo
 * plan** (decisión 7): haría ambiguo "cuántos créditos me quedan". Se rechaza
 * en las dos rutas con `USER_ALREADY_ACTIVE_IN_PLAN`. Continuar un plan por
 * tiempo sin hueco es una **Renewal** de la misma suscripción (ADR 0007).
 */
export class SubscriptionService extends BaseService {
  private readonly entitlement: EntitlementService;
  private readonly periods: SubscriptionPeriodService;
  private readonly customerService: CustomerService;
  private readonly invoiceService: InvoiceService;
  private readonly transactionService: TransactionService;
  private readonly emailService: EmailService;
  private readonly notificationService: NotificationService;
  private readonly permissionService: PermissionService;

  constructor(em: EntityManager, paymentProcessor: PaymentProcessor) {
    super(em, paymentProcessor);
    this.entitlement = new EntitlementService(em);
    this.periods = new SubscriptionPeriodService(em);
    this.customerService = new CustomerService(em);
    this.invoiceService = new InvoiceService(em);
    this.transactionService = new TransactionService(em, paymentProcessor);
    this.emailService = new EmailService();
    this.notificationService = new NotificationService(em);
    this.permissionService = new PermissionService(em);
  }

  // ═══════════════════════════════════════════
  // OPERACIONES DE USUARIO
  // ═══════════════════════════════════════════

  /**
   * Asigna un plan a un miembro. Punto de entrada único desde los fronts, y lo
   * que el miembro ya sostiene a **otro** plan nunca se migra ni se cancela (ADR
   * 0006, decisión 9): cambiar de plan se pide por `changePlan`.
   *
   * En un **External Plan** decide la fecha de inicio (ADR 0007). Siendo X el
   * fin del último periodo del miembro en ese mismo plan:
   *
   *  - En X, aunque ya haya pasado → **Renewal** de la misma suscripción. Un
   *    **Session Pack** no se renueva: es otra suscripción, que empieza en X.
   *  - Después de X → otra suscripción, con hueco (**Suscripción Futura** si aún
   *    no ha llegado).
   *  - Antes de X, con la suscripción vigente → **Trim**, solo si se confirma
   *    con `confirmTrim` y desde hoy: el periodo en curso acaba en esa fecha y
   *    ahí empieza el siguiente. Se avisa al miembro.
   *  - Antes de X en cualquier otro caso → se rechaza.
   *
   * Lo que ya hubiera programado a ese plan, periodo o Suscripción Futura, se
   * sustituye: la fecha se juzga como si no existiera, y solo si es válida deja
   * de existir.
   *
   * Un plan que la plataforma cobra empieza siempre hoy.
   *
   * Un External Plan da acceso sin cobro: asignarlo de cualquier forma, alta
   * incluida, exige gestionar los planes de la empresa del plan. El alta en un
   * plan global, sin empresa, no pide permiso; renovarlo, recortarlo o
   * sustituir lo programado, sí.
   *
   * @param input - Petición: miembro, plan, empresa y, opcionalmente, fecha de
   *   inicio, método de pago y días de prueba.
   * @param requester - Quién lo pide; sin él es una llamada interna de confianza.
   * @returns La suscripción añadida (201), o la que ya había, renovada o movida
   *   de fecha (200).
   * @throws ConflictError si la fecha pisa el último periodo de ese plan.
   * @throws BadRequestError si la fecha de inicio no le corresponde al plan
   *   (ver `validateStartDateForPlan`) o si un Trim dejaría sin días el periodo
   *   en curso.
   * @throws ForbiddenError si la petición exige un permiso que no tiene; no
   *   cambia nada.
   */
  public async createSubscription(
    input: CreateSubscriptionInput,
    requester?: AssignmentRequester
  ): Promise<ServiceResponse> {
    this.validateCreateInput(input);

    const user = await this.getUserOrFail(input.userId);
    const plan = await this.getActivePlanOrFail(input.planId);
    if (input.confirmTrim) {
      await this.assertManagesPlan(plan, input.companyId, requester);
    }
    this.validateStartDateForPlan(plan, input.startDate);

    // Un alta con cobro no puede ir en una transacción: un rollback no
    // devolvería el dinero.
    if (!isExternalPlan(plan)) {
      return (await this.assignPlan(user, plan, input, requester)).response;
    }

    const { response, redated } = await this.inTransaction(async service => {
      await service.lockSubscriptionsToPlan(
        user,
        plan,
        this.resolveBillingCompanyId(plan, input.companyId)
      );
      return service.assignPlan(user, plan, input, requester);
    });

    // Con la transacción ya confirmada: un fallo del aviso no deshace nada.
    if (redated) await this.notifyMemberDates(redated);
    return response;
  }

  /** `createSubscription`, ya validada y con las filas del plan bloqueadas. */
  private async assignPlan(
    user: User,
    plan: Plan,
    input: CreateSubscriptionInput,
    requester?: AssignmentRequester
  ): Promise<Assignment> {
    const now = new Date();
    const requested = startOfBusinessDay(input.startDate ?? now);
    const { all, last, future } = await this.findSubscriptionsToPlan(
      user,
      plan,
      this.resolveBillingCompanyId(plan, input.companyId) ?? input.companyId,
      now
    );
    const outcome = classifyStart(
      requested,
      last,
      now,
      last && (await this.periods.getUntrimmedEnd(last, now))
    );
    const trims =
      outcome.kind === 'overlap' &&
      !!input.confirmTrim &&
      mayTrimAt(requested, outcome.subscription, now);

    if (outcome.kind === 'overlap' && !trims) {
      throw new ConflictError(
        this.isBackdated(requested)
          ? CONFLICT_ERRORS.BACKDATED_OVERLAPS_EXISTING_ENTITLEMENT
          : CONFLICT_ERRORS.USER_ALREADY_ACTIVE_IN_PLAN
      );
    }
    if (outcome.kind === 'rewrites') {
      throw new ConflictError(CONFLICT_ERRORS.START_BEFORE_LAST_PERIOD_END);
    }
    if (trims && !leavesCurrentPeriod(requested, outcome.subscription)) {
      throw new BadRequestError(BAD_REQUEST_ERRORS.TRIM_LEAVES_NO_PERIOD);
    }
    if (
      isExternalPlan(plan) &&
      (plan.company ||
        outcome.kind === 'renewal' ||
        future ||
        (last && (await this.periods.hasScheduledPeriod(last, now))))
    ) {
      await this.assertManagesPlan(plan, input.companyId, requester);
    }
    const trimEnd = trims ? requested : undefined;
    if (
      outcome.kind === 'renewal' ||
      (outcome.kind === 'overlap' && isRenewable(outcome.subscription))
    ) {
      return this.renewSubscription(
        outcome.subscription,
        future,
        input,
        now,
        trimEnd
      );
    }

    // Primero se crea y luego se retira lo sustituido: si crear falla, lo
    // programado sigue como estaba.
    const start = outcome.kind === 'new' ? outcome.start : requested;
    if (this.isBackdated(start)) {
      this.assertNoOverlap(
        all.filter(s => s !== future),
        start,
        plan
      );
      const response = await this.createBackdatedSubscription(
        user,
        plan,
        input,
        start
      );
      if (future) await this.annulReplacedSubscription(future, now);
      return { response };
    }

    // Como máximo una Suscripción Futura **por plan** (ADR 0006, decisión 8):
    // la que ya hay a este plan se mueve, no se duplica.
    let subscription: Subscription;
    let response: ServiceResponse;
    if (future) {
      subscription = future;
      await this.periods.movePeriod(future, plan, start);
      await this.em.flush();
      response = createServiceResponse(
        200,
        'Subscription start date updated successfully',
        true,
        { subscription }
      );
    } else {
      subscription = await this.createFromScratch(user, plan, input, start);
      response = createServiceResponse(
        201,
        'Subscription created successfully',
        true,
        { subscription }
      );
    }

    const redates = last && (await this.redatePeriod(last, now, trimEnd));

    // Recortado hoy, su periodo ya ha acabado: no espera al cron, que la nueva
    // ya está vigente.
    if (trimEnd && last && isClosed(last, now)) {
      this.applyCanceledTransition(
        last,
        now,
        SubscriptionClosingReason.EXPIRED
      );
      this.appendHistory(
        last,
        'canceled',
        'system',
        'Closed at its trimmed end: another subscription took over'
      );
    }

    // La nueva releva a la vigente **del mismo plan**, que deja de renovar para
    // no solaparse con ella. Ninguna otra del Entitlement se toca.
    if (!future && last && isStillLive(last, now)) {
      last.cancelAtPeriodEnd = true;
      this.appendHistory(
        last,
        'cancel_scheduled',
        'system',
        `Scheduled to cancel at period end due to future subscription starting on ${inBusinessZone(start).format('YYYY-MM-DD')}`
      );
    }
    await this.em.flush();

    if (!redates) return { response };

    return {
      response,
      redated: {
        subscription,
        end: last.currentPeriodEnd!,
        next: {
          start: subscription.currentPeriodStart,
          end: subscription.currentPeriodEnd,
        },
      },
    };
  }

  /**
   * **Renewal** de un **External Plan**: el siguiente periodo empieza donde
   * acaba el último, en la misma suscripción. Da acceso y no confirma ningún
   * pago: no hay factura ni transacción.
   *
   * @param subscription - La última suscripción al plan, vigente o **Lapsed**.
   * @param future - La Suscripción Futura a ese plan, si la hay: se anula.
   * @param trimEnd - Con un **Trim**, dónde acaba antes el periodo en curso.
   */
  private async renewSubscription(
    subscription: Subscription,
    future: Subscription | undefined,
    input: CreateSubscriptionInput,
    now: Date,
    trimEnd?: Date
  ): Promise<Assignment> {
    if (future) await this.annulReplacedSubscription(future, now);
    const redates = await this.redatePeriod(subscription, now, trimEnd);

    if (isClosed(subscription, now)) this.reopen(subscription);
    const { periodStart, periodEnd } = this.periods.renew(subscription, now);

    subscription.metadata = {
      ...subscription.metadata,
      ...input.metadata,
      history: subscription.metadata?.history,
    };
    this.appendHistory(
      subscription,
      'renewed',
      'system',
      `Renewed without charge from ${periodStart.toISOString()} to ${periodEnd.toISOString()}`
    );
    await this.em.flush();

    return {
      response: createServiceResponse(
        200,
        'Subscription renewed successfully',
        true,
        { subscription }
      ),
      redated: redates
        ? {
            subscription,
            end: periodStart,
            next: { start: periodStart, end: periodEnd },
          }
        : undefined,
    };
  }

  /**
   * Prepara la suscripción para lo que se acaba de pedir: retira lo que tenía
   * programado, con su **Trim**, y si hay uno nuevo lo aplica.
   *
   * @returns Si cambian fechas que el miembro conoce por un aviso de Trim, o que
   *   debe conocer. Repetir el mismo recorte no cambia ninguna.
   */
  private async redatePeriod(
    subscription: Subscription,
    now: Date,
    trimEnd?: Date
  ): Promise<boolean> {
    const previousEnd = subscription.currentPeriodEnd;
    const wasTrimmed = await this.discardReplacedPeriod(subscription, now);
    if (!trimEnd) return wasTrimmed;

    const originalEnd = subscription.currentPeriodEnd!;
    await this.periods.trimPeriod(subscription, trimEnd);
    this.appendHistory(
      subscription,
      'trimmed',
      'system',
      `The current period ends on ${trimEnd.toISOString()} instead of ${originalEnd.toISOString()}`
    );
    return !wasTrimmed || previousEnd?.getTime() !== trimEnd.getTime();
  }

  /**
   * Retira el periodo programado de una suscripción porque otro lo sustituye.
   *
   * @returns Si estaba recortada.
   */
  private async discardReplacedPeriod(
    subscription: Subscription,
    now: Date
  ): Promise<boolean> {
    const discarded = await this.periods.discardScheduledPeriod(
      subscription,
      now
    );
    const wasTrimmed = await this.periods.restoreOriginalEnd(subscription, now);
    if (discarded) {
      this.appendHistory(
        subscription,
        'scheduled_period_annulled',
        'system',
        'The scheduled period was replaced by another start date'
      );
    }
    return wasTrimmed;
  }

  /** Anula una **Suscripción Futura** porque otra cosa la sustituye. */
  private async annulReplacedSubscription(
    future: Subscription,
    now: Date
  ): Promise<void> {
    await this.closeNow(future, now, SubscriptionClosingReason.ANNULLED);
    this.appendHistory(
      future,
      'annulled',
      'system',
      'Replaced by another start date before it started'
    );
    await this.em.flush();
  }

  /** Vuelve a dar acceso con una suscripción que ya había terminado. */
  private reopen(subscription: Subscription): void {
    subscription.status = SubscriptionStatus.ACTIVE;
    subscription.closingReason = undefined;
    subscription.canceledAt = undefined;
    subscription.endedAt = undefined;
    subscription.nextBillingDate = subscription.currentPeriodEnd;
    subscription.failedPaymentAttempts = 0;
    subscription.cancelAtPeriodEnd = true;
  }

  /**
   * Si el periodo programado ya ha empezado y el cron aún no ha pasado, lo pone
   * en curso. Toda operación que decida o escriba según el periodo debe
   * llamarlo antes. Un trial acaba con el periodo al que pertenecía.
   */
  private async startScheduledPeriod(
    subscription: Subscription,
    now = new Date()
  ): Promise<void> {
    const started = await this.periods.startScheduledPeriod(subscription, now);
    if (!started) return;

    if (subscription.status === SubscriptionStatus.TRIALING) {
      subscription.status = SubscriptionStatus.ACTIVE;
    }
    this.appendHistory(
      subscription,
      'period_started',
      'system',
      `The scheduled period started. It ends on ${subscription.currentPeriodEnd!.toISOString()}`
    );
  }

  /**
   * Ejecuta `work` en una transacción. Todo lo que deba ir en ella pasa por el
   * servicio que recibe: el `EntityManager` de este se queda fuera.
   */
  private inTransaction<T>(
    work: (service: SubscriptionService) => Promise<T>
  ): Promise<T> {
    return this.em.transactional(tem =>
      work(new SubscriptionService(tem, this.paymentProcessor!))
    );
  }

  /**
   * Bloquea, hasta que acabe la transacción, las suscripciones del miembro a un
   * plan y las relee: dos operaciones a la vez sobre lo programado a ese plan
   * se ponen en fila, y la segunda decide con lo que dejó la primera.
   *
   * @remarks Sin `populate`: Postgres no admite `FOR UPDATE` con un outer join.
   * El orden es fijo para que dos peticiones no se bloqueen entre sí.
   */
  private lockSubscriptionsToPlan(
    user: User,
    plan: Plan,
    company?: Company | string
  ): Promise<Subscription[]> {
    return this.lockSubscriptions({ user, plan, company: company ?? null });
  }

  private lockSubscriptions(
    where: FilterQuery<Subscription>
  ): Promise<Subscription[]> {
    return this.em.find(Subscription, where, {
      filters: false,
      lockMode: LockMode.PESSIMISTIC_WRITE,
      orderBy: { id: 'asc' },
      refresh: true,
    });
  }

  /**
   * Bloquea y relee una suscripción junto a las demás del miembro a su plan,
   * como hace `createSubscription`.
   */
  private async lockWithSiblings(subscription: Subscription): Promise<void> {
    await this.lockSubscriptionsToPlan(
      subscription.user,
      subscription.plan,
      subscription.company
    );
  }

  /**
   * Las suscripciones del miembro **a un plan concreto** en una empresa: la
   * última que ha empezado, cuyo fin de periodo es X, y la futura programada.
   *
   * @remarks Las reglas de solape razonan por plan (ADR 0006, decisión 8): una
   * suscripción a otro plan nunca bloquea ni se ve afectada. Las anuladas nunca
   * dieron acceso, así que no cuentan.
   */
  private async findSubscriptionsToPlan(
    user: User,
    plan: Plan,
    companyId: string,
    now: Date
  ): Promise<{
    all: Subscription[];
    last?: Subscription;
    future?: Subscription;
  }> {
    const found = await this.em.find(
      Subscription,
      { user, plan, company: companyId },
      {
        populate: ['user', 'customer', 'plan', 'defaultPaymentMethod'],
        filters: false,
        refresh: true,
      }
    );
    const all = found.filter(
      s =>
        s.plan.id === plan.id &&
        s.closingReason !== SubscriptionClosingReason.ANNULLED
    );
    for (const subscription of all) {
      await this.startScheduledPeriod(subscription, now);
    }

    return {
      all,
      last: selectLastSubscription(
        all.filter(s => !hasNotStarted(s, now)),
        now
      ),
      future: all.find(s => hasNotStarted(s, now) && isOpen(s)),
    };
  }

  /**
   * El periodo en curso de `subscription` va a acabar en `end`: la que espera
   * para seguir al mismo plan —el siguiente **Session Pack**, o una Suscripción
   * Futura— se retrasa hasta entonces, para no coincidir nunca las dos.
   *
   * @throws ConflictError si otra al mismo plan ya la ha relevado.
   */
  private async makeRoomUntil(
    subscription: Subscription,
    end: Date,
    now: Date
  ): Promise<void> {
    if (end <= now) return;

    const waiting = await this.findWaitingToPlan(
      subscription,
      subscription.plan,
      now
    );
    await this.pushBackTo(waiting, end);
  }

  /**
   * Las otras suscripciones del miembro a `plan` que aún no han empezado. No
   * cambia ninguna: ver `pushBackTo`.
   *
   * @throws ConflictError si otra a ese plan ya está vigente.
   */
  private async findWaitingToPlan(
    subscription: Subscription,
    plan: Plan,
    now: Date
  ): Promise<Subscription[]> {
    const others = await this.em.find(
      Subscription,
      {
        id: { $ne: subscription.id },
        user: subscription.user,
        plan,
        company: subscription.company ?? null,
        status: {
          $in: [SubscriptionStatus.ACTIVE, SubscriptionStatus.TRIALING],
        },
      },
      { filters: false, populate: ['plan'] }
    );
    for (const other of others) {
      await this.startScheduledPeriod(other, now);
      if (!hasNotStarted(other, now) && isStillLive(other, now)) {
        throw new ConflictError(CONFLICT_ERRORS.USER_ALREADY_ACTIVE_IN_PLAN);
      }
    }
    return others.filter(other => hasNotStarted(other, now));
  }

  /** Retrasa hasta `end` las que iban a empezar antes. */
  private async pushBackTo(waiting: Subscription[], end: Date): Promise<void> {
    for (const other of waiting) {
      if (other.currentPeriodStart! < end) {
        await this.periods.movePeriod(other, other.plan, end);
      }
    }
  }

  /**
   * Cambia el plan de una suscripción activa con prorrateo opcional.
   * Punto de entrada público — resuelve la suscripción por ID y delega
   * el trabajo real a executePlanChange().
   *
   * @remarks Una **Suscripción Futura** al plan nuevo se retrasa hasta que esta
   * acabe, para no coincidir nunca las dos.
   */
  public async changePlan(
    input: ChangePlanInput,
    requester?: AssignmentRequester
  ): Promise<ServiceResponse> {
    const { subscription, newPlan } =
      await this.resolveChangePlanTargets(input);
    await this.assertMayGrantAccess(newPlan, requester);

    // Con prorrateo hacia un plan cobrado puede haber un cobro, que un rollback
    // no devolvería: va sin transacción, y por tanto sin bloqueo.
    if (input.prorate && !isExternalPlan(newPlan)) {
      return this.executePlanChange(subscription, newPlan, true);
    }

    return this.inTransaction(async service => {
      // Todas las del miembro, no solo las de los dos planes: si aún no tiene
      // ninguna al nuevo, no habría nada que hiciera esperar a otro cambio.
      await service.lockSubscriptions({
        user: subscription.user,
        company: subscription.company ?? null,
      });
      const locked = await service.resolveChangePlanTargets(input);
      return service.executePlanChange(
        locked.subscription,
        locked.newPlan,
        input.prorate
      );
    });
  }

  /**
   * Actualiza método de pago, cantidad o metadata de una suscripción.
   * Para cambiar de plan usar changePlan() que gestiona el prorrateo.
   */
  public async updateSubscription(
    input: UpdateSubscriptionInput
  ): Promise<ServiceResponse> {
    if (!input.subscriptionId) {
      throw new BadRequestError(BAD_REQUEST_ERRORS.SUBSCRIPTION_ID_REQUIRED);
    }

    const subscription = await this.em.findOne(
      Subscription,
      { id: input.subscriptionId },
      { populate: ['user', 'plan', 'customer', 'defaultPaymentMethod'] }
    );

    if (!subscription) throw new NotFoundError('Subscription');

    if (input.quantity !== undefined) {
      if (input.quantity <= 0) {
        throw new BadRequestError(
          BAD_REQUEST_ERRORS.QUANTITY_MUST_BE_GREATER_THAN_0
        );
      }
      subscription.quantity = input.quantity;
    }

    if (input.paymentMethodId) {
      subscription.defaultPaymentMethod = await this.getPaymentMethodOrFail(
        input.paymentMethodId,
        subscription.customer
      );
      this.appendHistory(
        subscription,
        'payment_method_updated',
        'user',
        'Payment method updated'
      );
    }

    if (input.metadata) {
      subscription.metadata = { ...subscription.metadata, ...input.metadata };
    }

    await this.em.flush();

    return createServiceResponse(
      200,
      'Subscription updated successfully',
      true,
      {
        subscription,
      }
    );
  }

  /**
   * Cancela una suscripción — SIEMPRE de forma diferida (al final del período
   * ya pagado). El miembro conserva el acceso durante el período que pagó; el
   * CRON de billing (processBillingCycle) es quien realiza la transición real a
   * CANCELED cuando currentPeriodEnd vence. No está restringido a admins: un
   * miembro puede cancelar su propia suscripción.
   *
   * Anula también el periodo programado, si lo hay, y devuelve su fin original
   * al que estuviera recortado. Una **Suscripción Futura** es otra suscripción:
   * se anula aparte.
   *
   * El campo de entrada `cancelAtPeriodEnd` está OBSOLETO y se ignora en el
   * servidor: la cancelación es siempre diferida sea cual sea su valor. Se
   * mantiene en el esquema GraphQL para que el backoffice siga funcionando sin
   * cambios. La única ruta de terminación inmediata es la cancelación radical
   * de admin (radicalCancelSubscription). Ver ADR 0003.
   */
  public async cancelSubscription(
    input: CancelSubscriptionInput,
    requesterCompanyId?: string,
    requester?: SubscriptionRequester
  ): Promise<ServiceResponse> {
    if (!input.subscriptionId) {
      throw new BadRequestError(BAD_REQUEST_ERRORS.SUBSCRIPTION_ID_REQUIRED);
    }

    const subscription = await this.em.findOne(
      Subscription,
      { id: input.subscriptionId },
      { populate: ['plan', 'user', 'customer', 'defaultPaymentMethod'] }
    );

    if (!subscription) throw new NotFoundError('Subscription');
    this.assertBelongsToCompany(subscription, requesterCompanyId);
    this.assertMayCancel(subscription, requester);
    const actor = requester?.isAdmin ? requester.id : 'user';
    const annulledScheduled = await this.inTransaction(async service => {
      await service.lockWithSiblings(subscription);
      if (!subscription.isActive) {
        throw new BadRequestError(BAD_REQUEST_ERRORS.SUBSCRIPTION_NOT_ACTIVE);
      }

      const now = new Date();
      await service.startScheduledPeriod(subscription, now);

      // Cancelación siempre diferida: el periodo en curso se conserva entero, y
      // lo que se anula es la **Renewal** que aún no ha empezado.
      subscription.cancelAtPeriodEnd = true;
      service.appendHistory(
        subscription,
        'cancel_scheduled',
        actor,
        `Cancellation scheduled at period end. Reason: ${input.cancellationReason ?? 'not specified'}`
      );

      const annulled = await service.periods.discardScheduledPeriod(
        subscription,
        now
      );
      if (annulled) {
        await service.periods.restoreOriginalEnd(subscription, now);
        service.appendHistory(
          subscription,
          'scheduled_period_annulled',
          actor,
          `Scheduled period annulled by the cancellation. Access ends on ${subscription.currentPeriodEnd!.toISOString()}`
        );
      }

      if (input.cancellationReason) {
        subscription.metadata = {
          ...subscription.metadata,
          cancellation_reason: input.cancellationReason,
        };
      }

      await service.em.flush();
      return annulled;
    });

    if (requester) {
      const access = annulledScheduled
        ? `El siguiente periodo que tenías programado se ha anulado: mantienes el acceso hasta el ${this.formatDay(subscription.currentPeriodEnd!)}.`
        : 'Mantienes el acceso hasta el fin del periodo pagado.';
      await this.notifyMemberOfCancellationChange(
        subscription,
        requester.id,
        'Cancelación programada',
        `Tu suscripción a "${subscription.plan.name}" se ha cancelado y no se renovará. ${access}`
      );
    }

    return createServiceResponse(
      200,
      'Subscription cancellation scheduled at period end',
      true,
      {
        subscription,
      }
    );
  }

  /**
   * Cancelación RADICAL (inmediata) — única ruta de terminación instantánea,
   * reservada a administradores (gate de permisos en el resolver). Trunca el
   * período: el miembro pierde los días restantes. Requiere un motivo
   * obligatorio que queda en el audit log atribuido al admin.
   *
   * Deja la suscripción en un estado que satisface el invariante
   * "CANCELED ⇒ currentPeriodEnd <= now" por construcción. Ver ADR 0003.
   */
  public async radicalCancelSubscription(
    input: RadicalCancelSubscriptionInput,
    adminId: string,
    requesterCompanyId?: string
  ): Promise<ServiceResponse> {
    if (!input.subscriptionId) {
      throw new BadRequestError(BAD_REQUEST_ERRORS.SUBSCRIPTION_ID_REQUIRED);
    }
    if (!input.reason) {
      throw new BadRequestError(BAD_REQUEST_ERRORS.REASON_REQUIRED);
    }

    const subscription = await this.em.findOne(
      Subscription,
      { id: input.subscriptionId },
      { populate: ['plan', 'user'] }
    );

    if (!subscription) throw new NotFoundError('Subscription');
    this.assertBelongsToCompany(subscription, requesterCompanyId);

    const { isFuture: annulsFuture, restoredEnd } = await this.inTransaction(
      async service => {
        const toSamePlan = await service.lockSubscriptionsToPlan(
          subscription.user,
          subscription.plan,
          subscription.company
        );
        const now = new Date();
        await service.startScheduledPeriod(subscription, now);
        // Sobre una cerrada no se reescribe cuándo terminó.
        if (isClosed(subscription, now)) {
          throw new BadRequestError(
            BAD_REQUEST_ERRORS.SUBSCRIPTION_ALREADY_CLOSED
          );
        }
        // Una futura que aún no ha empezado no se corta: se anula. Si recortó al
        // Session Pack al que iba a relevar, este recupera sus días.
        const isFuture = hasNotStarted(subscription, now);
        await service.closeNow(
          subscription,
          now,
          isFuture
            ? SubscriptionClosingReason.ANNULLED
            : SubscriptionClosingReason.RADICAL_CANCELLATION
        );
        let restoredEnd: Date | undefined;
        if (isFuture) {
          for (const other of toSamePlan) {
            if (
              other !== subscription &&
              (await service.periods.restoreOriginalEnd(other, now))
            ) {
              restoredEnd = other.currentPeriodEnd;
            }
          }
        }

        service.appendHistory(
          subscription,
          'radical_canceled',
          adminId,
          `[ADMIN] Immediate (radical) cancellation. Reason: ${input.reason}`
        );
        subscription.metadata = {
          ...subscription.metadata,
          cancellation_reason: input.reason,
        };

        await service.em.flush();
        return { isFuture, restoredEnd };
      }
    );

    await this.notifyMemberOfCancellationChange(
      subscription,
      adminId,
      annulsFuture ? 'Suscripción anulada' : 'Suscripción cancelada',
      annulsFuture
        ? `Tu suscripción a "${subscription.plan.name}" que iba a empezar más adelante se ha anulado. Motivo: ${input.reason}${
            restoredEnd
              ? `. Tu periodo actual vuelve a acabar el ${this.formatDay(restoredEnd)}.`
              : ''
          }`
        : `Tu suscripción a "${subscription.plan.name}" se ha cancelado con efecto inmediato. Motivo: ${input.reason}`
    );

    return createServiceResponse(
      200,
      'Subscription cancelled immediately',
      true,
      {
        subscription,
      }
    );
  }

  /**
   * Anula una **Renewal** que aún no ha empezado: la suscripción vuelve a acabar
   * con su periodo en curso, con su fin original si se había recortado. Solo
   * admin (gate de permisos en el resolver).
   *
   * @remarks Una **Suscripción Futura** no tiene periodo programado: se anula
   * con `radicalCancelSubscription`.
   *
   * @throws BadRequestError si no hay periodo programado, también porque ya haya
   *   empezado: cortar un acceso en curso es una Cancelación radical.
   */
  public async annulScheduledPeriod(
    subscriptionId: string,
    adminId: string,
    requesterCompanyId?: string
  ): Promise<ServiceResponse> {
    const subscription = await this.em.findOne(
      Subscription,
      { id: subscriptionId },
      { populate: ['plan', 'user'] }
    );

    if (!subscription) throw new NotFoundError('Subscription');
    this.assertBelongsToCompany(subscription, requesterCompanyId);

    const wasTrimmed = await this.inTransaction(async service => {
      await service.lockWithSiblings(subscription);
      const now = new Date();
      if (!(await service.periods.discardScheduledPeriod(subscription, now))) {
        throw new BadRequestError(BAD_REQUEST_ERRORS.NO_SCHEDULED_PERIOD);
      }
      const restored = await service.periods.restoreOriginalEnd(
        subscription,
        now
      );

      service.appendHistory(
        subscription,
        'scheduled_period_annulled',
        adminId,
        `[ADMIN] Scheduled period annulled. Access ends on ${subscription.currentPeriodEnd!.toISOString()}`
      );
      await service.em.flush();
      return restored;
    });

    // El miembro conocía las fechas del Trim; de una Renewal no se le avisó.
    if (wasTrimmed) {
      await this.notifyMemberDates({
        subscription,
        end: subscription.currentPeriodEnd!,
      });
    }

    return createServiceResponse(200, 'Scheduled period annulled', true, {
      subscription,
    });
  }

  /**
   * Deshace una cancelación diferida mientras la suscripción sigue viva: vuelve
   * a renovar. Solo admin (gate de permisos en el resolver). Se rechaza si hay
   * una Suscripción Futura al mismo plan, porque renovar dejaría dos vigentes
   * al mismo plan: hay que anular antes la futura.
   */
  public async undoCancellation(
    subscriptionId: string,
    adminId: string,
    requesterCompanyId?: string
  ): Promise<ServiceResponse> {
    const subscription = await this.em.findOne(
      Subscription,
      { id: subscriptionId },
      { populate: ['plan', 'user'] }
    );

    if (!subscription) throw new NotFoundError('Subscription');
    this.assertBelongsToCompany(subscription, requesterCompanyId);

    await this.inTransaction(async service => {
      await service.lockWithSiblings(subscription);
      await service.startScheduledPeriod(subscription);
      if (isClosed(subscription, new Date())) {
        throw new BadRequestError(
          BAD_REQUEST_ERRORS.SUBSCRIPTION_ALREADY_CLOSED
        );
      }
      if (!subscription.cancelAtPeriodEnd) {
        throw new BadRequestError(
          BAD_REQUEST_ERRORS.CANCELLATION_NOT_SCHEDULED
        );
      }

      const samePlan = await service.em.find(Subscription, {
        id: { $ne: subscription.id },
        user: subscription.user,
        plan: subscription.plan,
        status: {
          $in: [SubscriptionStatus.ACTIVE, SubscriptionStatus.TRIALING],
        },
      });
      if (samePlan.some(s => isFutureSubscription(s))) {
        throw new ConflictError(
          CONFLICT_ERRORS.FUTURE_SUBSCRIPTION_BLOCKS_UNDO
        );
      }

      subscription.cancelAtPeriodEnd = false;
      service.appendHistory(
        subscription,
        'cancel_undone',
        adminId,
        '[ADMIN] Scheduled cancellation withdrawn: the subscription renews again'
      );

      await service.em.flush();
    });

    await this.notifyMemberOfCancellationChange(
      subscription,
      adminId,
      'Cancelación anulada',
      `Tu suscripción a "${subscription.plan.name}" ya no se cancelará: se renovará con normalidad.`
    );

    return createServiceResponse(
      200,
      'Subscription cancellation undone',
      true,
      {
        subscription,
      }
    );
  }

  /**
   * Pausa una suscripción activa.
   * El CRON no la tocará mientras esté en estado PAUSED.
   */
  public async pauseSubscription(
    subscriptionId: string,
    requesterCompanyId?: string,
    requester?: AssignmentRequester
  ): Promise<ServiceResponse> {
    const subscription = await this.em.findOne(
      Subscription,
      { id: subscriptionId },
      { populate: ['plan', 'user', 'customer', 'defaultPaymentMethod'] }
    );

    if (!subscription) throw new NotFoundError('Subscription');
    this.assertBelongsToCompany(subscription, requesterCompanyId);
    await this.assertMayGrantAccess(subscription.plan, requester);
    await this.inTransaction(async service => {
      await service.lockWithSiblings(subscription);
      if (!subscription.isActive) {
        throw new BadRequestError(
          BAD_REQUEST_ERRORS.ONLY_ACTIVE_SUBSCRIPTIONS_CAN_BE_PAUSED
        );
      }

      await service.startScheduledPeriod(subscription);
      subscription.status = SubscriptionStatus.PAUSED;
      subscription.nextBillingDate = undefined;

      service.appendHistory(
        subscription,
        'paused',
        'user',
        'Subscription paused by user'
      );

      await service.em.flush();
    });

    return createServiceResponse(
      200,
      'Subscription paused successfully',
      true,
      {
        subscription,
      }
    );
  }

  /**
   * Reanuda una suscripción pausada, con un acceso completo desde ahora. En un
   * External Plan no cuenta como otro periodo: sigue siendo el que se pausó.
   * Recalcula nextBillingDate a partir de hoy y cobra inmediatamente
   * si el período actual ya ha vencido.
   */
  public async resumeSubscription(
    subscriptionId: string,
    requesterCompanyId?: string,
    requester?: AssignmentRequester
  ): Promise<ServiceResponse> {
    const subscription = await this.em.findOne(
      Subscription,
      { id: subscriptionId },
      { populate: ['plan', 'user', 'customer', 'defaultPaymentMethod'] }
    );

    if (!subscription) throw new NotFoundError('Subscription');
    this.assertBelongsToCompany(subscription, requesterCompanyId);
    await this.assertMayGrantAccess(subscription.plan, requester);
    const now = new Date();
    await this.inTransaction(async service => {
      await service.lockWithSiblings(subscription);
      if (subscription.status !== SubscriptionStatus.PAUSED) {
        throw new BadRequestError(BAD_REQUEST_ERRORS.SUBSCRIPTION_NOT_PAUSED);
      }

      await service.startScheduledPeriod(subscription, now);
      await service.makeRoomUntil(
        subscription,
        service.periods.calculatePeriodEnd(now, subscription.plan),
        now
      );
      subscription.status = SubscriptionStatus.ACTIVE;
      await service.periods.resumePeriod(subscription, now);
      subscription.failedPaymentAttempts = 0;

      service.appendHistory(
        subscription,
        'resumed',
        'user',
        'Subscription resumed by user'
      );

      await service.em.flush();
    });

    // Fuera de la transacción: un rollback no devolvería el cobro.
    if (
      !isExternalPlan(subscription.plan) &&
      subscription.currentPeriodEnd &&
      subscription.currentPeriodEnd < now
    ) {
      await this.attemptCharge(subscription);
    }

    return createServiceResponse(
      200,
      'Subscription resumed successfully',
      true,
      {
        subscription,
      }
    );
  }

  /**
   * Reactiva una suscripción en estado PAST_DUE o CANCELED.
   *
   * External Plan → ACTIVE directo, sin requerir método de pago; si ya está
   * cerrada se rechaza, porque volver depende siempre de un administrador.
   * PAST_DUE → intenta cobrar las facturas pendientes y vuelve a ACTIVE.
   * CANCELED → crea un período nuevo desde hoy e intenta cobrar.
   *
   * Requiere método de pago válido solo si el plan tiene coste.
   */
  public async reactivateSubscription(
    subscriptionId: string,
    requesterCompanyId?: string
  ): Promise<ServiceResponse> {
    const subscription = await this.em.findOne(
      Subscription,
      { id: subscriptionId },
      { populate: ['user', 'plan', 'customer', 'defaultPaymentMethod'] }
    );

    if (!subscription) throw new NotFoundError('Subscription');
    this.assertBelongsToCompany(subscription, requesterCompanyId);

    const reactivableStatuses = [
      SubscriptionStatus.PAST_DUE,
      SubscriptionStatus.CANCELED,
      SubscriptionStatus.UNPAID,
      SubscriptionStatus.INCOMPLETE_EXPIRED,
    ];

    if (!reactivableStatuses.includes(subscription.status)) {
      throw new BadRequestError(
        `Cannot reactivate a subscription in status "${subscription.status}". ` +
          `Only ${reactivableStatuses.join(', ')} subscriptions can be reactivated.`
      );
    }

    // Un Session Pack es de un solo uso: reactivarlo abriría un periodo nuevo
    // sin créditos nuevos y con cancelAtPeriodEnd = false (renovable). La
    // ruta correcta es una suscripción nueva con el pack.
    if (this.isSessionPack(subscription.plan)) {
      throw new BadRequestError(
        BAD_REQUEST_ERRORS.CANNOT_REACTIVATE_SESSION_PACK
      );
    }

    const isFree = isExternalPlan(subscription.plan);

    await this.startScheduledPeriod(subscription);
    if (isFree && isClosed(subscription, new Date())) {
      throw new BadRequestError(
        BAD_REQUEST_ERRORS.CANNOT_REACTIVATE_EXTERNAL_PLAN
      );
    }

    if (!isFree) {
      const pm =
        subscription.defaultPaymentMethod ??
        (await this.getDefaultPaymentMethod(subscription.customer));

      const isPaymentMethodReady =
        !!pm?.externalToken && pm?.status === PaymentMethodStatus.ACTIVE;
      if (!isPaymentMethodReady) {
        throw new BadRequestError(
          BAD_REQUEST_ERRORS.VALID_PM_REQUIRED_REACTIVATE
        );
      }

      subscription.defaultPaymentMethod ??= pm;
    }

    const now = new Date();
    subscription.status = isFree
      ? SubscriptionStatus.ACTIVE
      : SubscriptionStatus.INCOMPLETE;
    subscription.failedPaymentAttempts = 0;
    subscription.canceledAt = undefined;
    subscription.endedAt = undefined;
    subscription.closingReason = undefined;
    subscription.cancelAtPeriodEnd = false;
    await this.periods.startPeriod(subscription, now);

    this.appendHistory(
      subscription,
      'reactivation_attempted',
      'user',
      isFree
        ? 'Free plan reactivated — no charge required'
        : 'User requested reactivation'
    );

    await this.em.flush();

    if (!isFree) {
      await this.attemptCharge(subscription);
      await this.em.refresh(subscription);
    }

    const success = subscription.status === SubscriptionStatus.ACTIVE;

    return createServiceResponse(
      success ? 200 : 402,
      success
        ? 'Subscription reactivated successfully'
        : 'Reactivation failed: payment could not be processed',
      success,
      { subscription }
    );
  }

  /**
   * Actualiza el método de pago de una suscripción PAST_DUE e intenta
   * cobrar las facturas pendientes de inmediato.
   */
  public async updatePaymentMethodAndRetry(
    subscriptionId: string,
    paymentMethodId: string,
    requesterCompanyId?: string
  ): Promise<ServiceResponse> {
    const subscription = await this.em.findOne(
      Subscription,
      { id: subscriptionId },
      { populate: ['user', 'plan', 'customer', 'defaultPaymentMethod'] }
    );

    if (!subscription) throw new NotFoundError('Subscription');
    this.assertBelongsToCompany(subscription, requesterCompanyId);

    const allowedStatuses = [
      SubscriptionStatus.PAST_DUE,
      SubscriptionStatus.UNPAID,
      SubscriptionStatus.INCOMPLETE,
    ];

    if (!allowedStatuses.includes(subscription.status)) {
      throw new BadRequestError(
        `This operation is only available for subscriptions in status: ${allowedStatuses.join(', ')}`
      );
    }

    subscription.defaultPaymentMethod = await this.getPaymentMethodOrFail(
      paymentMethodId,
      subscription.customer
    );
    subscription.failedPaymentAttempts = 0;

    this.appendHistory(
      subscription,
      'payment_method_updated',
      'user',
      'Payment method updated and immediate retry triggered'
    );

    await this.em.flush();

    await this.attemptCharge(subscription);
    await this.em.refresh(subscription);

    const success = subscription.status === SubscriptionStatus.ACTIVE;

    return createServiceResponse(
      success ? 200 : 402,
      success
        ? 'Payment method updated and subscription reactivated'
        : 'Payment method updated but charge still failed',
      success,
      { subscription }
    );
  }

  /**
   * Permite a un administrador forzar cambios en una suscripción.
   * Todos los cambios quedan registrados en el audit log (metadata.history).
   */
  public async adminOverride(
    input: AdminOverrideInput,
    requesterCompanyId?: string
  ): Promise<ServiceResponse> {
    if (!input.reason) {
      throw new BadRequestError(
        BAD_REQUEST_ERRORS.ADMIN_OVERRIDE_REASON_REQUIRED
      );
    }

    const subscription = await this.em.findOne(
      Subscription,
      { id: input.subscriptionId },
      { populate: ['plan', 'user'] }
    );

    if (!subscription) throw new NotFoundError('Subscription');
    this.assertBelongsToCompany(subscription, requesterCompanyId);

    const changes = await this.inTransaction(async service => {
      await service.lockWithSiblings(subscription);
      const now = new Date();
      await service.startScheduledPeriod(subscription, now);
      if (
        input.currentPeriodEnd !== undefined &&
        isOpen({ status: input.status ?? subscription.status })
      ) {
        await service.makeRoomUntil(subscription, input.currentPeriodEnd, now);
      }
      const changes: string[] = [];

      if (input.status !== undefined && input.status !== subscription.status) {
        // adminOverride ya NO puede transicionar a CANCELED: consolidamos todas
        // las rutas hacia CANCELED en el CRON (diferida) y la cancelación radical
        // de admin, de modo que el invariante CANCELED ⇒ período terminado se
        // mantenga por construcción. Ver ADR 0003 y radicalCancelSubscription.
        if (input.status === SubscriptionStatus.CANCELED) {
          throw new BadRequestError(
            BAD_REQUEST_ERRORS.ADMIN_OVERRIDE_CANNOT_CANCEL
          );
        }

        const oldStatus = subscription.status;
        subscription.status = input.status;
        // Nunca se llega aquí hacia CANCELED: deja de estar cerrada.
        subscription.closingReason = undefined;

        if (input.status === SubscriptionStatus.ACTIVE) {
          subscription.canceledAt = undefined;
          subscription.endedAt = undefined;
        }

        changes.push(`status: ${oldStatus} → ${input.status}`);
      }

      if (input.currentPeriodEnd !== undefined) {
        const old = subscription.currentPeriodEnd?.toISOString() ?? 'none';
        await service.periods.changePeriodEnd(
          subscription,
          input.currentPeriodEnd,
          now
        );
        changes.push(
          `currentPeriodEnd: ${old} → ${input.currentPeriodEnd.toISOString()}`
        );
      }

      if (input.nextBillingDate !== undefined) {
        const old = subscription.nextBillingDate?.toISOString() ?? 'none';
        subscription.nextBillingDate = input.nextBillingDate;
        changes.push(
          `nextBillingDate: ${old} → ${input.nextBillingDate.toISOString()}`
        );
      }

      if (input.resetFailedAttempts) {
        changes.push(
          `failedPaymentAttempts: ${subscription.failedPaymentAttempts} → 0`
        );
        subscription.failedPaymentAttempts = 0;
      }

      if (changes.length === 0) {
        throw new BadRequestError(BAD_REQUEST_ERRORS.ADMIN_OVERRIDE_NO_CHANGES);
      }

      if (input.status === SubscriptionStatus.ACTIVE) {
        await service.periods.recordGrantedPeriod(subscription);
      }

      service.appendHistory(
        subscription,
        'admin_override',
        input.adminId,
        `[ADMIN] ${input.reason} — Changes: ${changes.join(', ')}`
      );

      await service.em.flush();
      return changes;
    });

    return createServiceResponse(
      200,
      'Admin override applied successfully',
      true,
      {
        subscription,
        changes,
      }
    );
  }

  /**
   * Fuerza la renovación de una suscripción activa ahora mismo. Se rechaza en
   * un External Plan: no hay cobro que forzar.
   */
  public async forceRenewal(
    subscriptionId: string,
    adminId: string,
    requesterCompanyId?: string
  ): Promise<ServiceResponse> {
    const subscription = await this.em.findOne(
      Subscription,
      { id: subscriptionId },
      { populate: ['user', 'plan', 'customer', 'defaultPaymentMethod'] }
    );

    if (!subscription) throw new NotFoundError('Subscription');
    this.assertBelongsToCompany(subscription, requesterCompanyId);

    if (isExternalPlan(subscription.plan)) {
      throw new BadRequestError(
        BAD_REQUEST_ERRORS.EXTERNAL_PLAN_CANNOT_FORCE_RENEWAL
      );
    }

    const validStatuses = [
      SubscriptionStatus.ACTIVE,
      SubscriptionStatus.PAST_DUE,
      SubscriptionStatus.UNPAID,
    ];

    if (!validStatuses.includes(subscription.status)) {
      throw new BadRequestError(
        `Cannot force renewal on a subscription with status "${subscription.status}"`
      );
    }

    this.appendHistory(
      subscription,
      'force_renewal',
      adminId,
      'Admin forced immediate renewal'
    );

    await this.em.flush();
    await this.attemptCharge(subscription);
    await this.em.refresh(subscription);

    const success = subscription.status === SubscriptionStatus.ACTIVE;

    return createServiceResponse(
      success ? 200 : 402,
      success ? 'Renewal successful' : 'Renewal charge failed',
      success,
      { subscription }
    );
  }

  /**
   * Extiende el período actual de una suscripción añadiendo días gratuitos.
   *
   * @throws BadRequestError si ya está cerrada: los días no darían acceso. Un
   *   plan que la plataforma cobra solo lo está al cancelarse; con el periodo
   *   vencido y el pago pendiente aún se le puede dar margen.
   */
  public async extendPeriod(
    subscriptionId: string,
    days: number,
    adminId: string,
    reason: string,
    requesterCompanyId?: string
  ): Promise<ServiceResponse> {
    if (!days || days <= 0) {
      throw new BadRequestError(BAD_REQUEST_ERRORS.DAYS_MUST_BE_POSITIVE);
    }
    if (!reason) {
      throw new BadRequestError(BAD_REQUEST_ERRORS.REASON_REQUIRED);
    }

    const subscription = await this.em.findOne(
      Subscription,
      { id: subscriptionId },
      { populate: ['plan', 'user', 'customer', 'defaultPaymentMethod'] }
    );

    if (!subscription) throw new NotFoundError('Subscription');
    this.assertBelongsToCompany(subscription, requesterCompanyId);

    await this.inTransaction(async service => {
      await service.lockWithSiblings(subscription);
      const now = new Date();
      await service.startScheduledPeriod(subscription, now);
      if (
        subscription.status === SubscriptionStatus.CANCELED ||
        (isExternalPlan(subscription.plan) && isClosed(subscription, now))
      ) {
        throw new BadRequestError(
          BAD_REQUEST_ERRORS.SUBSCRIPTION_ALREADY_CLOSED
        );
      }
      const newEnd = service.addDays(
        subscription.currentPeriodEnd ?? now,
        days
      );
      if (isOpen(subscription)) {
        await service.makeRoomUntil(subscription, newEnd, now);
      }

      await service.periods.extendPeriod(subscription, days, now);
      subscription.nextBillingDate = newEnd;

      service.appendHistory(
        subscription,
        'period_extended',
        adminId,
        `[ADMIN] Period extended by ${days} days. New end: ${newEnd.toISOString()}. Reason: ${reason}`
      );

      await service.em.flush();
    });

    return createServiceResponse(200, `Period extended by ${days} days`, true, {
      subscription,
    });
  }

  /**
   * Aplica un crédito al siguiente cobro de una suscripción.
   */
  public async applyCredit(
    subscriptionId: string,
    amountInCents: number,
    adminId: string,
    reason: string,
    requesterCompanyId?: string
  ): Promise<ServiceResponse> {
    if (!amountInCents || amountInCents <= 0) {
      throw new BadRequestError(BAD_REQUEST_ERRORS.CREDIT_AMOUNT_POSITIVE);
    }
    if (!reason) {
      throw new BadRequestError(BAD_REQUEST_ERRORS.REASON_REQUIRED);
    }

    const subscription = await this.em.findOne(
      Subscription,
      { id: subscriptionId },
      { populate: ['plan'] }
    );

    if (!subscription) throw new NotFoundError('Subscription');
    this.assertBelongsToCompany(subscription, requesterCompanyId);

    if (amountInCents > subscription.plan.amount) {
      throw new BadRequestError(BAD_REQUEST_ERRORS.CREDIT_EXCEED_PLAN);
    }

    const existing = subscription.metadata?.pendingCredit ?? 0;
    subscription.metadata = {
      ...subscription.metadata,
      pendingCredit: existing + amountInCents,
      pendingCreditReason: reason,
    };

    this.appendHistory(
      subscription,
      'credit_applied',
      adminId,
      `[ADMIN] Credit of ${amountInCents} cents applied. Reason: ${reason}`
    );

    await this.em.flush();

    return createServiceResponse(
      200,
      `Credit of ${(amountInCents / 100).toFixed(2)} applied to next billing`,
      true,
      { subscription }
    );
  }

  /**
   * Ajuste manual de Session Credits por un admin (regalar una sesión,
   * corregir un error). Mueve creditsTotal en `delta` (positivo o negativo) y
   * exige motivo; queda auditado en el historial como `credit_adjusted` con
   * delta, motivo y actor. Gate de permisos en el resolver (el mismo que
   * radicalCancelSubscription).
   *
   * Rechaza si la suscripción es ilimitada (no es un pack), está cerrada
   * (CANCELED o periodo vencido, ver ADR 0004) o si el resultado dejaría
   * creditsUsed > creditsTotal o creditsTotal < 0.
   */
  public async adjustSessionCredits(
    input: AdjustSessionCreditsInput,
    adminId: string,
    requesterCompanyId?: string
  ): Promise<ServiceResponse> {
    if (!input.subscriptionId) {
      throw new BadRequestError(BAD_REQUEST_ERRORS.SUBSCRIPTION_ID_REQUIRED);
    }
    if (!input.reason?.trim()) {
      throw new BadRequestError(BAD_REQUEST_ERRORS.REASON_REQUIRED);
    }
    if (!Number.isInteger(input.delta) || input.delta === 0) {
      throw new BadRequestError(BAD_REQUEST_ERRORS.CREDIT_DELTA_INVALID);
    }

    const subscription = await this.em.findOne(Subscription, {
      id: input.subscriptionId,
    });

    if (!subscription) throw new NotFoundError('Subscription');
    this.assertBelongsToCompany(subscription, requesterCompanyId);

    if (
      subscription.creditsTotal === null ||
      subscription.creditsTotal === undefined
    ) {
      throw new BadRequestError(BAD_REQUEST_ERRORS.CREDIT_ADJUSTMENT_UNLIMITED);
    }
    if (isClosed(subscription, new Date())) {
      throw new BadRequestError(BAD_REQUEST_ERRORS.CREDIT_ADJUSTMENT_CLOSED);
    }

    const newTotal = subscription.creditsTotal + input.delta;
    if (newTotal < 0 || newTotal < (subscription.creditsUsed ?? 0)) {
      throw new BadRequestError(
        BAD_REQUEST_ERRORS.CREDIT_ADJUSTMENT_OUT_OF_BOUNDS
      );
    }

    const reason = input.reason.trim();
    subscription.creditsTotal = newTotal;

    const sign = input.delta > 0 ? '+' : '';
    this.appendHistory(
      subscription,
      'credit_adjusted',
      adminId,
      `[ADMIN] Session credits adjusted by ${sign}${input.delta} (total ${newTotal}). Reason: ${reason}`,
      { delta: input.delta, reason }
    );

    await this.em.flush();

    return createServiceResponse(200, 'Session credits adjusted', true, {
      subscription,
    });
  }

  public async getSubscription(
    subscriptionId: string,
    requesterCompanyId?: string
  ): Promise<ServiceResponse> {
    if (!subscriptionId)
      throw new BadRequestError(BAD_REQUEST_ERRORS.SUBSCRIPTION_ID_REQUIRED);

    const subscription = await this.em.findOne(
      Subscription,
      { id: subscriptionId },
      { populate: ['user', 'plan', 'customer', 'defaultPaymentMethod'] }
    );

    if (!subscription) throw new NotFoundError('Subscription');
    this.assertBelongsToCompany(subscription, requesterCompanyId);

    return createServiceResponse(
      200,
      'Subscription fetched successfully',
      true,
      {
        subscription,
      }
    );
  }

  public async listUserSubscriptions(userId: string): Promise<ServiceResponse> {
    if (!userId) throw new BadRequestError(BAD_REQUEST_ERRORS.USER_ID_REQUIRED);

    const user = await this.em.findOne(User, { id: userId });
    if (!user) throw new NotFoundError('User');

    const subscriptions = await this.em.find(Subscription, { user }, {
      populate: ['plan', 'defaultPaymentMethod'],
      orderBy: { created_at: QueryOrder.DESC },
    } as any);

    return createServiceResponse(
      200,
      'Subscriptions fetched successfully',
      true,
      {
        subscriptions,
      }
    );
  }

  /**
   * El **Entitlement** del miembro: todas sus suscripciones vigentes, más el
   * campo singular deprecado que conserva una app antigua.
   *
   * @remarks Vigente significa `ACTIVE`/`TRIALING` **con el periodo en curso**,
   * no solo el estado: una **Suscripción Futura** se guarda ya como
   * ACTIVE/TRIALING y no debe salir aquí. El predicado lo pone
   * {@link EntitlementService}, el único dueño de la pregunta (ADR 0006), para
   * que esta query y el payload de auth no puedan divergir.
   *
   * `subscriptions` va ordenado por fecha de inicio, como antes de delegar.
   * `subscription` resuelve con la misma regla determinista que los escalares
   * del payload (`selectReportedSubscription`, issue #20) y no con "el primero
   * por fecha de inicio": comprar un Session Pack no puede cambiar lo que
   * muestra una app que solo lee el singular.
   *
   * @param userId - Miembro cuyo Entitlement se consulta.
   * @returns El conjunto vigente y la suscripción reportada, o `null`.
   */
  public async getActiveSubscription(userId: string): Promise<ServiceResponse> {
    if (!userId) throw new BadRequestError(BAD_REQUEST_ERRORS.USER_ID_REQUIRED);

    const user = await this.em.findOne(User, { id: userId });
    if (!user) throw new NotFoundError('User');

    const entitlement = await this.entitlement.findLiveSubscriptions(
      userId,
      undefined,
      { populate: ['plan', 'defaultPaymentMethod', 'periods'] }
    );
    // Orden estable por fecha de inicio, el mismo que la query pedía a la base
    // de datos antes de delegar: los fronts pintan la lista tal cual.
    entitlement.sort(
      (a, b) =>
        (a.currentPeriodStart?.getTime() ?? 0) -
        (b.currentPeriodStart?.getTime() ?? 0)
    );

    return createServiceResponse(
      200,
      'Active subscription fetched successfully',
      true,
      {
        subscription: selectReportedSubscription(entitlement),
        subscriptions: entitlement,
      }
    );
  }

  /**
   * Las **Suscripciones Futuras** del miembro, aparte de su Entitlement: lo que
   * tiene programado y aún no le da acceso.
   *
   * @remarks Existe para que el administrador vea si una asignación movió la
   * futura que ya había al mismo plan — sin ella no tiene forma de saberlo — y
   * para que el miembro vea lo que le espera. Un miembro solo consulta las
   * suyas; las de otro exigen ser administrador.
   *
   * @param userId - Miembro cuyas futuras se consultan.
   * @param requester - Quién pregunta y si actúa como administrador.
   * @returns Las futuras, de la más próxima a la más lejana.
   */
  public async getFutureSubscriptions(
    userId: string,
    requester: SubscriptionRequester
  ): Promise<ServiceResponse> {
    if (!userId) throw new BadRequestError(BAD_REQUEST_ERRORS.USER_ID_REQUIRED);
    if (!requester.isAdmin && requester.id !== userId) {
      throw new ForbiddenError(
        'You can only see your own future subscriptions'
      );
    }

    const user = await this.em.findOne(User, { id: userId });
    if (!user) throw new NotFoundError('User');

    const futures = await this.entitlement.findFutureSubscriptions(
      userId,
      undefined,
      { populate: ['plan'] }
    );

    return createServiceResponse(
      200,
      'Future subscriptions fetched successfully',
      true,
      { subscriptions: futures }
    );
  }

  /**
   * Devuelve el audit log de cambios de estado de una suscripción.
   */
  public async getSubscriptionHistory(
    subscriptionId: string
  ): Promise<ServiceResponse> {
    const subscription = await this.em.findOne(Subscription, {
      id: subscriptionId,
    });

    if (!subscription) throw new NotFoundError('Subscription');

    const history = subscription.metadata?.history ?? [];

    return createServiceResponse(200, 'History fetched successfully', true, {
      history,
    });
  }

  public async getSubscriptionsStats(
    currentUser: CurrentUser
  ): Promise<ServiceResponse> {
    if (!currentUser) throw new UnauthorizedError();

    try {
      const subscriptions = await this.em
        .getRepository(Subscription)
        .find(
          { status: SubscriptionStatus.ACTIVE },
          { fields: ['plan.id', 'plan.name'] }
        );

      const grouped = new Map<string, { planName: string; count: number }>();

      for (const sub of subscriptions) {
        const plan = sub.plan;
        if (!plan) continue;
        const existing = grouped.get(plan.id);
        if (existing) {
          existing.count += 1;
        } else {
          grouped.set(plan.id, { planName: plan.name, count: 1 });
        }
      }

      const stats = Array.from(grouped.entries()).map(([planId, data]) => ({
        planId,
        planName: data.planName,
        count: data.count,
      }));

      return createServiceResponse(200, 'Stats calculated successfully', true, {
        stats,
      });
    } catch (error: any) {
      console.error(error);
      throw new InternalServerError(INTERNAL_ERRORS.ERROR_CALCULATING_STATS);
    }
  }

  /**
   * Punto de entrada del CRON de billing — ejecutar una vez al día (02:00 UTC).
   *
   * @remarks Un **External Plan** se cierra siempre al acabar su periodo, diga
   * lo que diga `cancelAtPeriodEnd` (salvo el de un plan global, que solo se
   * cierra si lo tiene marcado), y nunca llega a los pasos que abren uno
   * nuevo (fin de trial y renovación): solo un administrador lo renueva. Si lo
   * ha hecho, el periodo programado pasa a ser el periodo en curso.
   */
  public async processBillingCycle(): Promise<void> {
    console.log('[CRON] processBillingCycle — start');
    const now = new Date();

    const endedSubscriptions = await this.em.find(
      Subscription,
      {
        // Una ya cerrada no se vuelve a cerrar: perdería su motivo y la fecha
        // en que terminó.
        status: { $ne: SubscriptionStatus.CANCELED },
        currentPeriodEnd: { $lte: now },
        ...ENDS_WITH_ITS_PERIOD,
      },
      { populate: ['user'] }
    );

    console.log(
      `[CRON] ${endedSubscriptions.length} subscription periods ended`
    );
    for (const sub of endedSubscriptions) {
      await this.closeEnded(sub, now);
    }

    const expiringTrials = await this.em.find(
      Subscription,
      {
        status: SubscriptionStatus.TRIALING,
        trialEnd: { $lte: now },
        plan: { amount: { $gt: 0 } },
      },
      { populate: ['user', 'plan', 'customer', 'defaultPaymentMethod'] }
    );

    console.log(`[CRON] ${expiringTrials.length} trials expiring`);
    for (const sub of expiringTrials) {
      await this.transitionTrialToActive(sub);
    }

    const dueSubscriptions = await this.em.find(
      Subscription,
      {
        status: SubscriptionStatus.ACTIVE,
        nextBillingDate: { $lte: now },
        plan: { amount: { $gt: 0 } },
      },
      { populate: ['user', 'plan', 'customer', 'defaultPaymentMethod'] }
    );

    console.log(
      `[CRON] ${dueSubscriptions.length} subscriptions due for renewal`
    );
    for (const sub of dueSubscriptions) {
      await this.attemptCharge(sub);
    }

    console.log('[CRON] processBillingCycle — done');
  }

  /**
   * Cierra una suscripción cuyo periodo ha acabado, o la pasa al que tenía
   * programado. La relee bloqueada: un administrador puede haberla renovado o
   * cancelado mientras el CRON la tenía cargada.
   */
  private async closeEnded(
    subscription: Subscription,
    now: Date
  ): Promise<void> {
    await this.inTransaction(async service => {
      await service.lockWithSiblings(subscription);
      if (subscription.status === SubscriptionStatus.CANCELED) return;

      await service.startScheduledPeriod(subscription, now);
      if (isClosed(subscription, now)) {
        service.applyCanceledTransition(
          subscription,
          now,
          SubscriptionClosingReason.EXPIRED
        );
        service.appendHistory(
          subscription,
          'canceled',
          'system',
          subscription.cancelAtPeriodEnd
            ? 'Canceled at period end (scheduled)'
            : 'Closed at period end: an external plan never renews by itself'
        );
      }
      await service.em.flush();
    });
  }

  /**
   * Avisa a los miembros cuyo último día de acceso es mañana y no tienen nada
   * programado que lo continúe.
   *
   * @remarks El fin es exclusivo: lo que acaba el 28 a las 00:00 tiene el 27
   * como último día. `endedAt` no sirve aquí: solo la tienen las ya cerradas.
   *
   * @returns A cuántas suscripciones se ha avisado.
   */
  public async notifyExpiringSubscriptions(): Promise<number> {
    const now = new Date();
    const tomorrow = inBusinessZone(now).startOf('day').add(1, 'day');
    const dayAfter = tomorrow.clone().add(1, 'day');

    const ending = await this.em.find(
      Subscription,
      {
        status: {
          $in: [SubscriptionStatus.ACTIVE, SubscriptionStatus.TRIALING],
        },
        currentPeriodEnd: { $gt: tomorrow.toDate(), $lte: dayAfter.toDate() },
        ...ENDS_WITH_ITS_PERIOD,
      },
      { populate: ['user', 'plan', 'company', 'periods'], filters: false }
    );
    const expiring = await this.withoutContinuation(ending, now);

    console.log(`[CRON] ${expiring.length} subscriptions expiring tomorrow`);
    for (const subscription of expiring) await this.notifyExpiry(subscription);

    return expiring.length;
  }

  /**
   * Las que de verdad dejan al miembro sin ese plan: sin periodo programado ni
   * **Suscripción Futura** al mismo plan. Necesita `periods` populado.
   */
  private async withoutContinuation(
    ending: Subscription[],
    now: Date
  ): Promise<Subscription[]> {
    const notRenewed = ending.filter(
      s => accessEndOf(s)?.getTime() === s.currentPeriodEnd?.getTime()
    );
    if (!notRenewed.length) return [];

    const futures = await this.em.find(
      Subscription,
      {
        user: { id: { $in: notRenewed.map(s => s.user.id) } },
        status: {
          $in: [SubscriptionStatus.ACTIVE, SubscriptionStatus.TRIALING],
        },
        currentPeriodStart: { $gt: now },
      },
      { filters: false }
    );
    return notRenewed.filter(
      s =>
        !futures.some(
          f =>
            f.id !== s.id && f.user.id === s.user.id && f.plan.id === s.plan.id
        )
    );
  }

  // ═══════════════════════════════════════════
  // OPERACIONES DE ADMIN
  // ═══════════════════════════════════════════

  /**
   * Crea la suscripción desde cero, con o sin trial según el plan. Nada que
   * sustituir: lo que el miembro ya sostenga a otros planes sigue su curso.
   */
  private async createFromScratch(
    user: User,
    plan: Plan,
    input: CreateSubscriptionInput,
    baseStart: Date
  ): Promise<Subscription> {
    const customer = await this.customerService.getOrCreateCustomer(user);
    const billingCompanyId = this.resolveBillingCompanyId(
      plan,
      input.companyId
    );

    const paymentMethod = input.paymentMethodId
      ? await this.getPaymentMethodOrFail(input.paymentMethodId, customer)
      : await this.getDefaultPaymentMethod(customer);

    // Un Session Pack nunca lleva trial, venga de donde venga el valor.
    const trialDays = this.isSessionPack(plan)
      ? 0
      : (input.trialPeriodDays ?? plan.trialPeriodDays ?? 0);
    const isTrialing = trialDays > 0;

    const trialStart = isTrialing ? baseStart : undefined;
    const trialEnd = isTrialing
      ? this.addDays(baseStart, trialDays)
      : undefined;
    const periodEnd = isTrialing
      ? trialEnd!
      : this.periods.calculatePeriodEnd(baseStart, plan);

    const subscription = this.periods.createWithFirstPeriod(
      {
        user,
        customer,
        plan,
        defaultPaymentMethod: paymentMethod ?? undefined,
        company: billingCompanyId,
        status: isTrialing
          ? SubscriptionStatus.TRIALING
          : SubscriptionStatus.INCOMPLETE,
        trialStart,
        trialEnd,
        quantity: input.quantity ?? 1,
        failedPaymentAttempts: 0,
        ...this.buildCreditSnapshot(plan),
        // TEMPORAL: toda suscripcion nueva nace marcada para cancelarse al
        // terminar su periodo actual. El CRON (processBillingCycle) ya
        // respeta este flag y la pasara a CANCELED en cuanto currentPeriodEnd
        // se cumpla, sin renovacion automatica. Pendiente: cuando se
        // implemente el flujo de renovacion real en produccion, este valor
        // dejara de ser fijo y pasara a depender de la decision del usuario
        // (ej. un toggle de "renovacion automatica" en el input).
        // EXCEPCION PERMANENTE: un Session Pack nunca se auto-renueva, asi que
        // para packs este flag seguira siendo true aunque llegue ese toggle.
        cancelAtPeriodEnd: true,
        metadata: {
          ...input.metadata,
          history: [
            this.buildHistoryEntry('created', 'system', 'Subscription created'),
          ],
        },
      },
      baseStart,
      periodEnd
    );

    await this.em.flush();

    if (!isTrialing) {
      await this.attemptCharge(subscription);
    }

    return subscription;
  }

  /**
   * Suscripción Retroactiva (imagen especular de la Suscripción Futura):
   * plan gratuito con fecha de inicio en el pasado. Modela una membresía en
   * efectivo/manual que el admin liquida fuera de la plataforma y registra
   * desde el día en que el miembro empezó a usar el gym.
   *
   * Se crea ACTIVE con las fechas retroactivas y SIN pasar por attemptCharge:
   *  - No hay nada que cobrar en un plan gratuito.
   *  - Evita el reset de fechas a hoy de la ruta de cobro (los días ya usados
   *    los absorbe el miembro: su período termina antes, no se le regalan).
   *
   * La validez del período (que aún no haya transcurrido entero) ya la
   * garantizó validateStartDateForPlan(), y el llamador ya ha comprobado que no
   * colisiona con otra suscripción **al mismo plan** (assertNoOverlap).
   */
  private async createBackdatedSubscription(
    user: User,
    plan: Plan,
    input: CreateSubscriptionInput,
    backdatedStart: Date
  ): Promise<ServiceResponse> {
    const periodEnd = this.periods.calculatePeriodEnd(backdatedStart, plan);
    // input.companyId es obligatorio (validateCreateInput) y resolveBilling
    // devuelve como mínimo ese valor, así que la empresa siempre está resuelta.
    const billingCompanyId =
      this.resolveBillingCompanyId(plan, input.companyId) ?? input.companyId;

    const customer = await this.customerService.getOrCreateCustomer(user);

    const subscription = this.periods.createWithFirstPeriod(
      {
        user,
        customer,
        plan,
        company: billingCompanyId,
        status: SubscriptionStatus.ACTIVE,
        quantity: input.quantity ?? 1,
        failedPaymentAttempts: 0,
        ...this.buildCreditSnapshot(plan),
        // Misma regla TEMPORAL que createFromScratch: nace marcada
        // para cancelarse al terminar su período; el CRON la pasará a CANCELED
        // cuando currentPeriodEnd venza. (Para packs, permanente: nunca renuevan.)
        cancelAtPeriodEnd: true,
        metadata: {
          ...input.metadata,
          backdated: true,
          history: [
            this.buildHistoryEntry(
              'backdated_cash',
              'system',
              `Backdated (cash/manual) subscription created. ` +
                `Backdated start ${inBusinessZone(backdatedStart).format('YYYY-MM-DD')}, ` +
                `period ends ${inBusinessZone(periodEnd).format('YYYY-MM-DD')}.`
            ),
          ],
        },
      },
      backdatedStart,
      periodEnd
    );

    await this.em.flush();

    return createServiceResponse(
      201,
      'Backdated subscription created successfully',
      true,
      { subscription }
    );
  }

  /**
   * Rechaza el backdating si alguna de las suscripciones del miembro **a ese
   * mismo plan** en estado ACTIVE/TRIALING/PAST_DUE/PAUSED tiene un periodo que
   * se solape con el de la nueva (cola pasada y futura). Una CANCELED nunca
   * bloquea aquí: si acabó por vencer, de sus días ya se ocupa `classifyStart`.
   *
   * @remarks La pregunta es **por plan** (ADR 0006, decisión 8), no por
   * Entitlement: registrar un bono en efectivo a un miembro que ya tiene
   * membresía es justo para lo que existe la Suscripción Retroactiva.
   *
   * El fin es exclusivo: empezar en el instante en que otra acaba no solapa.
   */
  private assertNoOverlap(
    toSamePlan: Subscription[],
    newStart: Date,
    plan: Plan
  ): void {
    const newEnd = this.periods.calculatePeriodEnd(newStart, plan);
    const blocking = [
      SubscriptionStatus.ACTIVE,
      SubscriptionStatus.TRIALING,
      SubscriptionStatus.PAST_DUE,
      SubscriptionStatus.PAUSED,
    ];

    const overlaps = toSamePlan.some(
      s =>
        blocking.includes(s.status) &&
        !!s.currentPeriodStart &&
        !!s.currentPeriodEnd &&
        s.currentPeriodStart < newEnd &&
        newStart < s.currentPeriodEnd
    );
    if (overlaps) {
      throw new ConflictError(
        CONFLICT_ERRORS.BACKDATED_OVERLAPS_EXISTING_ENTITLEMENT
      );
    }
  }

  /**
   * Núcleo del cambio de plan, sin resolución de IDs: recibe la
   * Subscription y el Plan ya cargados.
   *
   * Solo lo usa `changePlan`: el cambio de plan es siempre explícito, pedido
   * por el frontend y nombrando la suscripción a migrar. `createSubscription`
   * ya no llega aquí — desde el ADR 0006 (decisión 9) siempre añade.
   *
   * Dividido en pasos privados con nombre propio para mantener la
   * complejidad cognitiva baja.
   */
  private async executePlanChange(
    subscription: Subscription,
    newPlan: Plan,
    prorate?: boolean
  ): Promise<ServiceResponse> {
    const oldPlan = subscription.plan;
    const now = new Date();

    // No hay prorrateo con sentido entre días y créditos: un cambio hacia o
    // desde un Session Pack se rechaza siempre. La ruta correcta es
    // cancelación diferida + Suscripción Futura con el nuevo plan.
    if (this.isSessionPack(oldPlan) || this.isSessionPack(newPlan)) {
      throw new BadRequestError(
        BAD_REQUEST_ERRORS.CANNOT_CHANGE_PLAN_WITH_SESSION_PACK
      );
    }
    await this.startScheduledPeriod(subscription, now);
    const waiting = await this.findWaitingToPlan(subscription, newPlan, now);

    if (prorate) {
      await this.applyPlanChangeProration(subscription, oldPlan, newPlan, now);
    }

    const end = await this.periods.changePeriodPlan(subscription, newPlan, now);
    await this.pushBackTo(waiting, end);

    this.appendHistory(
      subscription,
      'plan_changed',
      'user',
      `Plan changed from "${oldPlan.name}" to "${newPlan.name}"${
        prorate ? ' with proration' : ''
      }`
    );

    await this.em.flush();

    return createServiceResponse(200, 'Plan changed successfully', true, {
      subscription,
    });
  }

  // ═══════════════════════════════════════════
  // LECTURA
  // ═══════════════════════════════════════════

  /**
   * Resuelve y valida la suscripción y el plan nuevo para changePlan.
   * Agrupa las cuatro validaciones de entrada en un solo paso.
   */
  private async resolveChangePlanTargets(
    input: ChangePlanInput
  ): Promise<{ subscription: Subscription; newPlan: Plan }> {
    if (!input.subscriptionId || !input.newPlanId) {
      throw new BadRequestError(BAD_REQUEST_ERRORS.SUB_AND_PLAN_REQUIRED);
    }

    const subscription = await this.em.findOne(
      Subscription,
      { id: input.subscriptionId },
      { populate: ['user', 'plan', 'customer', 'defaultPaymentMethod'] }
    );

    if (!subscription) throw new NotFoundError('Subscription');
    if (!subscription.isActive) {
      throw new BadRequestError(
        BAD_REQUEST_ERRORS.ONLY_ACTIVE_OR_TRIAL_CAN_CHANGE_PLAN
      );
    }

    const newPlan = await this.em.findOne(
      Plan,
      { id: input.newPlanId, isActive: true },
      { filters: { companyContext: false }, populate: ['company'] }
    );

    if (!newPlan) throw new NotFoundError('New plan not found or inactive');
    if (newPlan.id === subscription.plan.id) {
      throw new BadRequestError(BAD_REQUEST_ERRORS.NEW_PLAN_SAME_AS_CURRENT);
    }

    await this.assertNotAlreadyLiveInPlan(subscription, newPlan);

    return { subscription, newPlan };
  }

  /**
   * Decisión 7 del ADR 0006, en la ruta de cambio de plan: el miembro no puede
   * acabar con dos suscripciones vigentes al mismo plan.
   *
   * @remarks Cambiar de plan hacia uno que el miembro ya sostiene dejaría dos
   * vigentes idénticas, y con ellas la pregunta "¿cuántos créditos me quedan?"
   * sin respuesta. La ruta para encadenar dos periodos del mismo plan es una
   * **Suscripción Futura**. La pregunta se le hace al {@link EntitlementService},
   * único dueño de "qué sostiene el miembro ahora mismo".
   *
   * @param subscription - La suscripción que se va a migrar; se excluye de la
   *   comprobación, que solo mira a las **otras** del Entitlement.
   * @param newPlan - El plan de destino.
   * @throws ConflictError `USER_ALREADY_ACTIVE_IN_PLAN` si ya hay una vigente
   *   a ese plan.
   */
  private async assertNotAlreadyLiveInPlan(
    subscription: Subscription,
    newPlan: Plan
  ): Promise<void> {
    const companyId =
      this.extractCompanyId(subscription.company) ??
      this.extractCompanyId(newPlan.company);

    const entitlement = await this.entitlement.findLiveSubscriptions(
      subscription.user.id,
      companyId,
      { populate: ['plan'] }
    );

    const alreadyLive = entitlement.some(
      live => live.id !== subscription.id && live.plan.id === newPlan.id
    );

    if (alreadyLive) {
      throw new ConflictError(CONFLICT_ERRORS.USER_ALREADY_ACTIVE_IN_PLAN);
    }
  }

  /**
   * Calcula la fracción de período restante y la diferencia prorrateada
   * entre el plan viejo y el nuevo en el instante `now`.
   */
  private calculateProration(
    subscription: Subscription,
    oldPlan: Plan,
    newPlan: Plan,
    now: Date
  ): { fractionRemaining: number; proratedDiff: number } | null {
    if (!subscription.currentPeriodStart || !subscription.currentPeriodEnd) {
      return null;
    }

    const periodTotal =
      subscription.currentPeriodEnd.getTime() -
      subscription.currentPeriodStart.getTime();
    const periodElapsed =
      now.getTime() - subscription.currentPeriodStart.getTime();
    const periodRemaining = Math.max(0, periodTotal - periodElapsed);
    const fractionRemaining = periodRemaining / periodTotal;

    const oldPlanCredit = Math.round(oldPlan.amount * fractionRemaining);
    const newPlanCharge = Math.round(newPlan.amount * fractionRemaining);

    return {
      fractionRemaining,
      proratedDiff: newPlanCharge - oldPlanCredit,
    };
  }

  /**
   * Orquesta el prorrateo: si es upgrade cobra la diferencia ahora, si es
   * downgrade acredita la diferencia para el siguiente cobro.
   * No hace nada si no se puede calcular el prorrateo (faltan fechas de
   * período) o si la diferencia es cero.
   */
  private async applyPlanChangeProration(
    subscription: Subscription,
    oldPlan: Plan,
    newPlan: Plan,
    now: Date
  ): Promise<void> {
    const proration = this.calculateProration(
      subscription,
      oldPlan,
      newPlan,
      now
    );
    if (!proration) return;

    const { proratedDiff, fractionRemaining } = proration;

    if (proratedDiff > 0) {
      await this.chargePlanUpgradeProration(
        subscription,
        oldPlan,
        newPlan,
        proratedDiff,
        fractionRemaining,
        now
      );
    } else if (proratedDiff < 0) {
      this.creditPlanDowngradeProration(
        subscription,
        oldPlan,
        newPlan,
        proratedDiff
      );
    }
  }

  /**
   * Cobra la diferencia prorrateada de un upgrade: crea la Invoice, ejecuta
   * el cargo, y la marca pagada o la anula según el resultado.
   * Si no hay métdo de pago válido, no hace nada (el plan se aplicará sin
   * cobro retroactivo — comportamiento previo conservado).
   */
  private async chargePlanUpgradeProration(
    subscription: Subscription,
    oldPlan: Plan,
    newPlan: Plan,
    proratedDiff: number,
    fractionRemaining: number,
    now: Date
  ): Promise<void> {
    const pm = subscription.defaultPaymentMethod;
    const isPaymentMethodReady =
      !!pm?.externalToken && pm?.status === PaymentMethodStatus.ACTIVE;
    if (!isPaymentMethodReady) {
      return;
    }

    const description = `Plan upgrade proration: ${oldPlan.name} → ${newPlan.name}`;
    const companyId = this.extractCompanyId(subscription.company);

    const prorationInvoice = await this.invoiceService.createInvoice({
      userId: subscription.user.id,
      subscriptionId: subscription.id,
      subtotal: proratedDiff,
      currency: newPlan.currency,
      dueDate: now,
      description,
      lineItems: [
        {
          description: `Prorated upgrade from "${oldPlan.name}" to "${newPlan.name}"`,
          amount: proratedDiff,
          currency: newPlan.currency,
          fractionRemaining,
        },
      ],
      companyId,
    });

    const chargeResult = await this.transactionService.createCharge({
      userId: subscription.user.id,
      amount: proratedDiff,
      currency: newPlan.currency,
      paymentMethodId: pm.id,
      invoiceId: prorationInvoice.id,
      subscriptionId: subscription.id,
      description,
      companyId,
    });

    const { transaction } = chargeResult.data as {
      transaction?: { status?: string };
    };

    if (transaction?.status !== 'succeeded') {
      await this.invoiceService.voidInvoice(prorationInvoice.id);
      throw new BadRequestError(BAD_REQUEST_ERRORS.PRORATION_CHARGE_FAILED);
    }

    await this.invoiceService.markAsPaid(prorationInvoice.id, now);
  }

  /**
   * Acredita en metadata.pendingCredit la diferencia de un downgrade, para
   * descontarla del siguiente cobro de renovación.
   */
  private creditPlanDowngradeProration(
    subscription: Subscription,
    oldPlan: Plan,
    newPlan: Plan,
    proratedDiff: number
  ): void {
    const credit = Math.abs(proratedDiff);
    subscription.metadata = {
      ...subscription.metadata,
      pendingCredit: (subscription.metadata?.pendingCredit ?? 0) + credit,
      pendingCreditReason: `Plan downgrade: ${oldPlan.name} → ${newPlan.name}`,
    };
  }

  // ═══════════════════════════════════════════
  // LÓGICA DE COBRO Y DUNNING
  // ═══════════════════════════════════════════

  private async attemptCharge(subscription: Subscription): Promise<void> {
    const now = startOfBusinessDay();

    if (isExternalPlan(subscription.plan)) {
      subscription.status = SubscriptionStatus.ACTIVE;
      // Endurecemos el guard: no reescribimos las fechas a hoy salvo que el
      // período empiece HOY a las 00:00; un bono que releva a otro empieza a la
      // hora en que ese acaba. Antes se reescribía en todo lo "no futuro", lo
      // que aplastaba las fechas de una Suscripción Retroactiva (inicio
      // pasado) si llegaba hasta aquí. Defensivo: la ruta dedicada de
      // backdating ni siquiera invoca attemptCharge.
      const startsToday =
        !subscription.currentPeriodStart ||
        inBusinessZone(subscription.currentPeriodStart).isSame(now);
      if (startsToday) {
        await this.periods.startPeriod(subscription, now);
      }
      this.appendHistory(
        subscription,
        'renewed',
        'system',
        'Free plan — no charge required'
      );
      await this.em.flush();
      return;
    }

    let invoice: Invoice;
    try {
      invoice = await this.invoiceService.createForSubscription(subscription);
    } catch (err: any) {
      console.error(
        `[Billing] Could not create invoice for subscription ${subscription.id}:`,
        err.message
      );
      return;
    }

    const pm = subscription.defaultPaymentMethod;

    if (!pm?.externalToken || pm.status !== PaymentMethodStatus.ACTIVE) {
      console.warn(
        `[Billing] Subscription ${subscription.id} has no valid payment method`
      );
      await this.handleFailedPayment(subscription, invoice);
      return;
    }

    const pendingCredit: number = subscription.metadata?.pendingCredit ?? 0;
    const baseAmount = subscription.plan.amount;
    const chargeAmount = Math.max(0, baseAmount - pendingCredit);

    if (chargeAmount === 0) {
      await this.invoiceService.markAsPaid(invoice.id, now);

      subscription.status = SubscriptionStatus.ACTIVE;
      await this.periods.startPaidPeriod(subscription, now, invoice);
      subscription.failedPaymentAttempts = 0;
      subscription.metadata = {
        ...subscription.metadata,
        pendingCredit: 0,
        pendingCreditReason: undefined,
      };

      this.appendHistory(
        subscription,
        'renewed',
        'system',
        'Renewed using pending credit (no charge)'
      );
      await this.em.flush();
      return;
    }

    const chargeResponse = await this.transactionService.createCharge({
      userId: subscription.user.id,
      amount: chargeAmount,
      currency: subscription.plan.currency,
      paymentMethodId: pm.id,
      invoiceId: invoice.id,
      subscriptionId: subscription.id,
      description: `Renewal — ${subscription.plan.name}`,
      companyId: this.extractCompanyId(subscription.company),
    });

    const { transaction } = chargeResponse as {
      transaction?: { status?: string };
    };

    if (transaction?.status === 'succeeded') {
      await this.invoiceService.markAsPaid(invoice.id, now);

      subscription.status = SubscriptionStatus.ACTIVE;
      await this.periods.startPaidPeriod(subscription, now, invoice);
      subscription.failedPaymentAttempts = 0;

      if (pendingCredit > 0) {
        subscription.metadata = {
          ...subscription.metadata,
          pendingCredit: 0,
          pendingCreditReason: undefined,
        };
      }

      this.appendHistory(
        subscription,
        'renewed',
        'system',
        `Renewed successfully. Charged: ${chargeAmount} cents`
      );
      await this.em.flush();

      console.log(
        `[Billing] Subscription ${subscription.id} renewed successfully`
      );
    } else {
      await this.handleFailedPayment(subscription, invoice);
    }
  }

  private async handleFailedPayment(
    subscription: Subscription,
    _invoice: Invoice
  ): Promise<void> {
    subscription.failedPaymentAttempts += 1;

    const attempt = subscription.failedPaymentAttempts;
    const { maxAttempts, retryIntervalDays } = DUNNING_CONFIG;

    if (attempt >= maxAttempts) {
      subscription.status = SubscriptionStatus.PAST_DUE;
      subscription.nextBillingDate = undefined;

      this.appendHistory(
        subscription,
        'past_due',
        'system',
        `Moved to PAST_DUE after ${attempt} failed payment attempts`
      );

      console.warn(
        `[Billing] Subscription ${subscription.id} → PAST_DUE after ${attempt} attempts`
      );

      await this.notifyPaymentFailed(subscription);
    } else {
      const daysUntilRetry =
        retryIntervalDays[attempt - 1] ?? retryIntervalDays.at(-1)!;

      subscription.nextBillingDate = this.addDays(new Date(), daysUntilRetry);

      this.appendHistory(
        subscription,
        'payment_failed',
        'system',
        `Payment attempt ${attempt}/${maxAttempts} failed. Next retry in ${daysUntilRetry} days`
      );

      console.warn(
        `[Billing] Subscription ${subscription.id} charge failed ` +
          `(attempt ${attempt}/${maxAttempts}). Next retry in ${daysUntilRetry} days`
      );
    }

    await this.em.flush();
  }

  /** Solo planes cobrados: el trial de un External Plan acaba con su periodo. */
  private async transitionTrialToActive(
    subscription: Subscription
  ): Promise<void> {
    const now = new Date();
    subscription.status = SubscriptionStatus.ACTIVE;
    await this.periods.startPeriod(subscription, now);
    subscription.failedPaymentAttempts = 0;

    this.appendHistory(
      subscription,
      'trial_ended',
      'system',
      'Trial period ended — transitioning to active'
    );

    await this.em.flush();

    console.log(
      `[Billing] Trial ended for subscription ${subscription.id}. Attempting first charge.`
    );
    await this.attemptCharge(subscription);
  }

  // ═══════════════════════════════════════════
  // AUDIT LOG
  // ═══════════════════════════════════════════

  /**
   * Transición común a CANCELED que comparten las dos únicas rutas vivas: el
   * CRON de billing (cancelación diferida) y la cancelación radical de admin.
   * Fija el estado, el motivo y las fechas de cancelación/fin y limpia el
   * próximo cobro.
   * Cada llamador añade su propia entrada de historial, y la ruta radical trunca
   * además currentPeriodEnd = now. Ver ADR 0003.
   */
  private applyCanceledTransition(
    subscription: Subscription,
    now: Date,
    reason: SubscriptionClosingReason
  ): void {
    subscription.status = SubscriptionStatus.CANCELED;
    subscription.closingReason = reason;
    subscription.canceledAt = now;
    subscription.endedAt = now;
    subscription.nextBillingDate = undefined;
  }

  /**
   * Cierra la suscripción en este instante, truncando su periodo: el invariante
   * CANCELED ⇒ período terminado se mantiene por construcción.
   */
  private async closeNow(
    subscription: Subscription,
    now: Date,
    reason: SubscriptionClosingReason
  ): Promise<void> {
    this.applyCanceledTransition(subscription, now, reason);
    await this.periods.cutPeriod(subscription, now);
    subscription.cancelAtPeriodEnd = false;
  }

  private appendHistory(
    subscription: Subscription,
    event: string,
    actor: string,
    detail: string,
    extra: Record<string, any> = {}
  ): void {
    const entry = this.buildHistoryEntry(event, actor, detail, extra);
    const current: any[] = subscription.metadata?.history ?? [];
    subscription.metadata = {
      ...subscription.metadata,
      history: [...current, entry],
    };
  }

  private buildHistoryEntry(
    event: string,
    actor: string,
    detail: string,
    extra: Record<string, any> = {}
  ): Record<string, any> {
    // extra va primero: los campos base (event/actor/timestamp) nunca se
    // sobrescriben desde un llamador.
    return {
      ...extra,
      event,
      actor,
      detail,
      timestamp: new Date().toISOString(),
    };
  }

  // ═══════════════════════════════════════════
  // HELPERS PRIVADOS
  // ═══════════════════════════════════════════

  private validateCreateInput(input: CreateSubscriptionInput): void {
    if (!input.userId || !input.planId || !input.companyId) {
      throw new BadRequestError(BAD_REQUEST_ERRORS.REQUIRED_FIELDS);
    }
    if (input.quantity !== undefined && input.quantity <= 0) {
      throw new BadRequestError(
        BAD_REQUEST_ERRORS.QUANTITY_MUST_BE_GREATER_THAN_0
      );
    }
    if (input.trialPeriodDays !== undefined && input.trialPeriodDays < 0) {
      throw new BadRequestError(BAD_REQUEST_ERRORS.TRIAL_PERIOD_NEGATIVE);
    }
    if (input.startDate) {
      const start = inBusinessZone(input.startDate);
      if (!start.isValid()) {
        throw new BadRequestError(BAD_REQUEST_ERRORS.INVALID_START_DATE);
      }
      // NOTA: la validación de "pasado/hoy/futuro" según el plan NO se hace
      // aquí — este validador corre antes de cargar el Plan y no puede ver
      // plan.amount. La autoridad única sobre la fecha de inicio es
      // validateStartDateForPlan(), que sí conoce el plan (backdating solo
      // se permite para planes gratuitos). Aquí solo validamos el formato.
    }
  }

  /**
   * Autoridad única sobre la fecha de inicio, ya con el Plan cargado (algo
   * que validateCreateInput no puede saber). Reglas:
   *
   *  - Plan de pago (amount > 0): SIEMPRE debe empezar hoy. Ni pasado ni
   *    futuro — el cobro es inmediato, no tiene sentido diferirlo ni
   *    retroactivarlo.
   *
   *  - Plan gratuito (amount === 0) con inicio en el PASADO → Suscripción
   *    Retroactiva. Permitida solo si el período resultante (calculado desde
   *    la fecha retroactiva) termina estrictamente después de hoy; si el
   *    período completo ya transcurrió, se rechaza.
   *
   *  - Plan gratuito con inicio hoy o en el futuro → sin cambios (el flujo
   *    de Suscripción Futura existente lo gestiona).
   *
   * La colisión con otras suscripciones activas NO se comprueba aquí — es
   * asíncrona y vive en createSubscription().
   */
  private validateStartDateForPlan(
    plan: Plan,
    startDate?: string | Date
  ): void {
    if (!startDate) return;

    const start = inBusinessZone(startDate);
    const today = inBusinessZone();

    if (!isExternalPlan(plan)) {
      if (!start.isSame(today, 'day')) {
        throw new BadRequestError(
          BAD_REQUEST_ERRORS.PAID_PLAN_MUST_START_TODAY
        );
      }
      return;
    }

    // Plan gratuito con inicio en el pasado: solo si aún queda período vivo.
    if (start.isBefore(today, 'day')) {
      const periodEnd = this.periods.calculatePeriodEnd(
        startOfBusinessDay(startDate),
        plan
      );
      if (!inBusinessZone(periodEnd).isAfter(today, 'day')) {
        throw new BadRequestError(
          BAD_REQUEST_ERRORS.BACKDATED_PERIOD_ALREADY_ELAPSED
        );
      }
    }
  }

  /** ¿Empieza antes de hoy? */
  private isBackdated(start: Date): boolean {
    return inBusinessZone(start).isBefore(inBusinessZone(), 'day');
  }

  private async getUserOrFail(userId: string): Promise<User> {
    const user = await this.em.findOne(User, { id: userId });
    if (!user) throw new NotFoundError('User');
    return user;
  }

  private async getActivePlanOrFail(planId: string): Promise<Plan> {
    const plan = await this.em.findOne(
      Plan,
      { id: planId, isActive: true },
      { filters: { companyContext: false }, populate: ['company'] }
    );
    if (!plan) throw new NotFoundError('Plan not found or inactive');
    return plan;
  }

  /**
   * Extrae de forma segura el ID de una relacion ManyToOne sin importar si
   * llego populada (objeto con .id), como Reference sin inicializar de
   * MikroORM, o ya como string plano.
   *
   * Centraliza la logica que antes estaba duplicada (y rota) en 5 sitios
   * distintos como (entity.relation as any)?.id ?? entity.relation ??
   * undefined - ese patron fallaba silenciosamente cuando la relacion no
   * estaba populada, devolviendo undefined en vez del id real.
   */
  private extractCompanyId(relation: unknown): string | undefined {
    if (!relation) return undefined;
    if (typeof relation === 'string') return relation;
    if (typeof relation === 'object' && 'id' in (relation as any)) {
      return (relation as any).id as string;
    }
    const ref = relation as any;
    if (typeof ref.getEntity === 'function') {
      try {
        return ref.getEntity()?.id;
      } catch {
        // entidad no cargada en memoria - seguimos con el siguiente accesor
      }
    }
    if (typeof ref.unwrap === 'function') {
      return ref.unwrap()?.id;
    }
    return undefined;
  }

  /**
   * Resuelve a que empresa pertenece el cobro de una suscripcion.
   *
   * Regla: si el plan pertenece a una empresa (plan.company), esa empresa
   * es SIEMPRE la que debe recibir el dinero via Stripe Connect -
   * independientemente de cual sea la empresa activa del usuario que se
   * suscribe. Si el plan es global (sin empresa, plan.company es null),
   * se respeta el companyId recibido en el input.
   */
  private resolveBillingCompanyId(
    plan: Plan,
    inputCompanyId?: string
  ): string | undefined {
    const planCompanyId = this.extractCompanyId(plan.company);

    if (planCompanyId) {
      if (inputCompanyId && inputCompanyId !== planCompanyId) {
        console.warn(
          `[SubscriptionService] companyId mismatch: plan belongs to company ` +
            `${planCompanyId} but request came from company ${inputCompanyId}. ` +
            `Using the plan's company for billing.`
        );
      }
      return planCompanyId;
    }

    return inputCompanyId;
  }

  /**
   * Exige gestionar los planes en la empresa del plan, que puede no ser la que
   * el solicitante tiene activa: sus permisos en una no valen en otra.
   */
  private async assertManagesPlan(
    plan: Plan,
    inputCompanyId: string,
    requester?: AssignmentRequester
  ): Promise<void> {
    if (!requester || requester.isSuperAdmin) return;

    const companyId =
      this.resolveBillingCompanyId(plan, inputCompanyId) ?? inputCompanyId;
    const permissionNames =
      companyId === requester.activeCompanyId
        ? requester.permissionNames
        : await this.permissionService.getLoginPermissionNames(
            requester,
            companyId
          );

    if (
      !hasPermissions(
        { permissionNames },
        plansPermissions.CREATE_UPDATE_DELETE
      )
    ) {
      throw new ForbiddenError();
    }
  }

  /**
   * Un **External Plan** de una empresa da acceso sin cobro, así que solo lo
   * concede quien gestiona sus planes. En un plan cobrado decide el cobro.
   */
  private async assertMayGrantAccess(
    plan: Plan,
    requester?: AssignmentRequester
  ): Promise<void> {
    const companyId = this.extractCompanyId(plan.company);
    if (!isExternalPlan(plan) || !companyId) return;

    await this.assertManagesPlan(plan, companyId, requester);
  }

  /**
   * Un miembro solo cancela sus propias suscripciones; la de otro exige ser
   * administrador. Sin requester es una llamada interna de confianza.
   */
  private assertMayCancel(
    subscription: Subscription,
    requester?: SubscriptionRequester
  ): void {
    if (!requester || requester.isAdmin) return;

    if (subscription.user?.id !== requester.id) {
      throw new ForbiddenError('You can only cancel your own subscriptions');
    }
  }

  /**
   * Verifica que una suscripcion pertenece a la empresa activa del usuario
   * que esta intentando operarla.
   */
  private assertBelongsToCompany(
    subscription: Subscription,
    requesterCompanyId?: string
  ): void {
    if (!requesterCompanyId) return;

    const subscriptionCompanyId = this.extractCompanyId(subscription.company);

    if (!subscriptionCompanyId) return;

    if (subscriptionCompanyId !== requesterCompanyId) {
      throw new ForbiddenError(
        'This subscription does not belong to your active company'
      );
    }
  }

  private async getPaymentMethodOrFail(
    paymentMethodId: string,
    customer: Customer
  ): Promise<PaymentMethod> {
    const pm = await this.em.findOne(PaymentMethod, {
      id: paymentMethodId,
      customer,
      status: PaymentMethodStatus.ACTIVE,
    });
    if (!pm) throw new NotFoundError('Payment method not found or inactive');
    return pm;
  }

  private async getDefaultPaymentMethod(
    customer: Customer
  ): Promise<PaymentMethod | null> {
    return this.em.findOne(PaymentMethod, {
      customer,
      isDefault: true,
      status: PaymentMethodStatus.ACTIVE,
    });
  }

  /** Un plan es Session Pack si tiene un nº finito de créditos. */
  private isSessionPack(plan: Plan): boolean {
    return plan.sessionCount !== null && plan.sessionCount !== undefined;
  }

  /**
   * Snapshot de créditos al crear una suscripción (ver CONTEXT.md → Session
   * Credit). Se copia `plan.sessionCount` para que editar el plan después no
   * altere los packs ya vendidos. null ⇒ ilimitado.
   */
  private buildCreditSnapshot(plan: Plan): {
    creditsTotal: number | null;
    creditsUsed: number;
  } {
    return {
      creditsTotal: plan.sessionCount ?? null,
      creditsUsed: 0,
    };
  }

  /** Avisa de su último día por email y por notificación, cada uno a su suerte. */
  private async notifyExpiry(subscription: Subscription): Promise<void> {
    const { user, plan } = subscription;
    // El fin es exclusivo: un instante antes aún es el último día.
    const lastDay = this.formatDay(
      new Date(subscription.currentPeriodEnd!.getTime() - 1)
    );

    const deliveries = [
      this.notificationService.sendToUser(
        user.id,
        '⚠️ Tu suscripción está a punto de terminar',
        `Tu último día de "${plan.name}" es el ${lastDay}. Contacta con tu gimnasio para renovarla.`,
        { type: 'info', subscriptionId: subscription.id },
        this.extractCompanyId(subscription.company)
      ),
    ];
    if (user.email) {
      deliveries.push(
        this.emailService.sendEmail({
          from: process.env.GMAIL_USER!,
          to: user.email,
          subject: 'Tu suscripción está a punto de terminar',
          html: sendSubscriptionExpiryWarning({
            memberName: user.name?.trim(),
            planName: plan.name,
            gymName: subscription.company?.name?.trim(),
            lastDay,
          }),
        })
      );
    }

    for (const result of await Promise.allSettled(deliveries)) {
      if (result.status === 'rejected') {
        console.error('Error sending expiry notice:', result.reason);
      }
    }
  }

  /**
   * Avisa al miembro de que otra persona ha cancelado su suscripción o ha
   * deshecho la cancelación. Si es él mismo quien actúa, no hay nada que
   * contarle. Secundaria: un fallo de la notificación no deshace la operación.
   */
  private async notifyMemberOfCancellationChange(
    subscription: Subscription,
    actorId: string,
    title: string,
    body: string
  ): Promise<void> {
    const memberId = subscription.user?.id;
    if (!memberId || memberId === actorId) return;

    try {
      await this.notificationService.sendToUser(
        memberId,
        title,
        body,
        { type: 'info', subscriptionId: subscription.id },
        this.extractCompanyId(subscription.company)
      );
    } catch (error) {
      console.error(
        'Error sending subscription cancellation notification:',
        error
      );
    }
  }

  /**
   * Cuenta al miembro sus nuevas fechas en un plan tras un **Trim**, o tras
   * deshacerlo. Secundaria: un fallo de la notificación no deshace la operación.
   */
  private async notifyMemberDates({
    subscription,
    end,
    next,
  }: MemberDates): Promise<void> {
    const current = `Tu periodo actual de "${subscription.plan.name}" acaba el ${this.formatDay(end)}`;
    try {
      await this.notificationService.sendToUser(
        subscription.user.id,
        'Nuevas fechas de tu suscripción',
        next
          ? `${current} y el siguiente va del ${this.formatDay(next.start!)} al ${this.formatDay(next.end!)}.`
          : `${current}. El siguiente periodo que tenías programado se ha anulado.`,
        { type: 'info', subscriptionId: subscription.id },
        this.extractCompanyId(subscription.company)
      );
    } catch (error) {
      console.error('Error sending subscription dates notification:', error);
    }
  }

  /** Un día para mostrarlo, en la zona horaria de los gimnasios. */
  private formatDay(date: Date): string {
    return inBusinessZone(date).format('DD/MM/YYYY');
  }

  private async notifyPaymentFailed(subscription: Subscription): Promise<void> {
    const { user } = subscription;

    const config: EmailConfig = {
      from: process.env.GMAIL_USER!,
      to: user.email!,
      subject: 'No hemos podido procesar tu pago',
      html: `<p>Hola ${user.name},</p>
             <p>No hemos podido cobrar la renovación de tu suscripción <strong>${subscription.plan.name}</strong>.</p>
             <p>Por favor actualiza tu método de pago para continuar disfrutando del servicio.</p>`,
    };

    await Promise.allSettled([
      this.emailService.sendEmail(config),
      this.notificationService.sendToUser(
        user.id,
        '❌ Pago fallido',
        'No hemos podido procesar el pago de tu suscripción. Actualiza tu método de pago.'
      ),
    ]);
  }
}
