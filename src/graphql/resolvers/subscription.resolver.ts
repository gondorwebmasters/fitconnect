import { daysUntil, Subscription } from '../../entities/Subscription';
import { SubscriptionPeriod } from '../../entities/SubscriptionPeriod';
import { SubscriptionPeriodService } from '../../services/subscription-period.service';
import { SubscriptionService } from '../../services/subscription.service';
import { ContextProps } from '../../types/resolvers';
import { handleError, UnauthorizedError } from '../../utils/errors.util';
import {
  hasPermissions,
  plansPermissions,
  subcriptionsPermissions,
  usersPermissions,
} from '../../utils/permissions';
import { withPermissions } from '../middlewares/permissions';

// ═══════════════════════════════════════════
// QUERIES
// ═══════════════════════════════════════════

export const getSubscription = async (
  _: any,
  args: { subscriptionId: string },
  context: ContextProps
) => {
  try {
    const service = new SubscriptionService(
      context.em,
      context.paymentProcessor
    );
    return await service.getSubscription(
      args.subscriptionId,
      context.currentUser?.activeCompanyId
    );
  } catch (error: any) {
    return handleError(error);
  }
};

export const listUserSubscriptions = async (
  _: any,
  args: { userId: string },
  context: ContextProps
) => {
  try {
    const service = new SubscriptionService(
      context.em,
      context.paymentProcessor
    );
    return await service.listUserSubscriptions(args.userId);
  } catch (error: any) {
    return handleError(error);
  }
};

export const getActiveSubscription = async (
  _: any,
  args: { userId: string },
  context: ContextProps
) => {
  try {
    const service = new SubscriptionService(
      context.em,
      context.paymentProcessor
    );
    return await service.getActiveSubscription(args.userId);
  } catch (error: any) {
    return handleError(error);
  }
};

export const getFutureSubscriptions = async (
  _: any,
  args: { userId: string },
  context: ContextProps
) => {
  try {
    if (!context.currentUser) throw new UnauthorizedError();

    const service = new SubscriptionService(
      context.em,
      context.paymentProcessor
    );
    return await service.getFutureSubscriptions(args.userId, {
      id: context.currentUser.id,
      isAdmin: hasPermissions(
        context.currentUser,
        plansPermissions.CREATE_UPDATE_DELETE
      ),
    });
  } catch (error: any) {
    return handleError(error);
  }
};

export const getSubscriptionsStats = async (
  _: any,
  __: any,
  context: ContextProps
) => {
  try {
    const service = new SubscriptionService(
      context.em,
      context.paymentProcessor
    );
    return await service.getSubscriptionsStats(context.currentUser);
  } catch (error: any) {
    return handleError(error);
  }
};

export const getSubscriptionHistory = async (
  _: any,
  args: { subscriptionId: string },
  context: ContextProps
) => {
  try {
    const service = new SubscriptionService(
      context.em,
      context.paymentProcessor
    );
    return await service.getSubscriptionHistory(args.subscriptionId);
  } catch (error: any) {
    return handleError(error);
  }
};

// ═══════════════════════════════════════════
// MUTATIONS — USUARIO
// ═══════════════════════════════════════════

export const createSubscription = async (
  _: any,
  args: { subscription: any },
  context: ContextProps
) => {
  try {
    if (!context.currentUser) throw new UnauthorizedError();

    const service = new SubscriptionService(
      context.em,
      context.paymentProcessor
    );
    return await service.createSubscription(
      {
        ...args.subscription,
        companyId: context.currentUser.activeCompanyId,
      },
      context.currentUser
    );
  } catch (error: any) {
    return handleError(error);
  }
};

export const changePlan = async (
  _: any,
  args: { input: any },
  context: ContextProps
) => {
  try {
    if (!context.currentUser) throw new UnauthorizedError();

    const service = new SubscriptionService(
      context.em,
      context.paymentProcessor
    );
    return await service.changePlan(args.input, context.currentUser);
  } catch (error: any) {
    return handleError(error);
  }
};

export const updateSubscription = async (
  _: any,
  args: { subscription: any },
  context: ContextProps
) => {
  try {
    const service = new SubscriptionService(
      context.em,
      context.paymentProcessor
    );
    return await service.updateSubscription(args.subscription);
  } catch (error: any) {
    return handleError(error);
  }
};

export const cancelSubscription = async (
  _: any,
  args: { input: any },
  context: ContextProps
) => {
  try {
    if (!context.currentUser) throw new UnauthorizedError();

    const service = new SubscriptionService(
      context.em,
      context.paymentProcessor
    );
    return await service.cancelSubscription(
      args.input,
      context.currentUser?.activeCompanyId,
      {
        id: context.currentUser.id,
        isAdmin: hasPermissions(
          context.currentUser,
          plansPermissions.CREATE_UPDATE_DELETE
        ),
      }
    );
  } catch (error: any) {
    return handleError(error);
  }
};

export const pauseSubscription = async (
  _: any,
  args: { subscriptionId: string },
  context: ContextProps
) => {
  try {
    if (!context.currentUser) throw new UnauthorizedError();

    const service = new SubscriptionService(
      context.em,
      context.paymentProcessor
    );
    return await service.pauseSubscription(
      args.subscriptionId,
      context.currentUser.activeCompanyId,
      context.currentUser
    );
  } catch (error: any) {
    return handleError(error);
  }
};

export const resumeSubscription = async (
  _: any,
  args: { subscriptionId: string },
  context: ContextProps
) => {
  try {
    if (!context.currentUser) throw new UnauthorizedError();

    const service = new SubscriptionService(
      context.em,
      context.paymentProcessor
    );
    return await service.resumeSubscription(
      args.subscriptionId,
      context.currentUser.activeCompanyId,
      context.currentUser
    );
  } catch (error: any) {
    return handleError(error);
  }
};

export const reactivateSubscription = async (
  _: any,
  args: { subscriptionId: string },
  context: ContextProps
) => {
  try {
    const service = new SubscriptionService(
      context.em,
      context.paymentProcessor
    );
    return await service.reactivateSubscription(
      args.subscriptionId,
      context.currentUser?.activeCompanyId
    );
  } catch (error: any) {
    return handleError(error);
  }
};

export const updatePaymentMethodAndRetry = async (
  _: any,
  args: { subscriptionId: string; paymentMethodId: string },
  context: ContextProps
) => {
  try {
    const service = new SubscriptionService(
      context.em,
      context.paymentProcessor
    );
    return await service.updatePaymentMethodAndRetry(
      args.subscriptionId,
      args.paymentMethodId,
      context.currentUser?.activeCompanyId
    );
  } catch (error: any) {
    return handleError(error);
  }
};

// ═══════════════════════════════════════════
// MUTATIONS — ADMIN
// ═══════════════════════════════════════════

export const radicalCancelSubscription = async (
  _: any,
  args: { input: { subscriptionId: string; reason: string } },
  context: ContextProps
) => {
  try {
    const service = new SubscriptionService(
      context.em,
      context.paymentProcessor
    );
    return await service.radicalCancelSubscription(
      args.input,
      context.currentUser.id,
      context.currentUser?.activeCompanyId
    );
  } catch (error: any) {
    return handleError(error);
  }
};

export const annulScheduledPeriod = async (
  _: any,
  args: { subscriptionId: string },
  context: ContextProps
) => {
  try {
    const service = new SubscriptionService(
      context.em,
      context.paymentProcessor
    );
    return await service.annulScheduledPeriod(
      args.subscriptionId,
      context.currentUser.id,
      context.currentUser?.activeCompanyId
    );
  } catch (error: any) {
    return handleError(error);
  }
};

export const undoSubscriptionCancellation = async (
  _: any,
  args: { subscriptionId: string },
  context: ContextProps
) => {
  try {
    const service = new SubscriptionService(
      context.em,
      context.paymentProcessor
    );
    return await service.undoCancellation(
      args.subscriptionId,
      context.currentUser.id,
      context.currentUser?.activeCompanyId
    );
  } catch (error: any) {
    return handleError(error);
  }
};

export const adminOverrideSubscription = async (
  _: any,
  args: { input: any },
  context: ContextProps
) => {
  try {
    const service = new SubscriptionService(
      context.em,
      context.paymentProcessor
    );
    return await service.adminOverride(
      {
        ...args.input,
        adminId: context.currentUser.id,
      },
      context.currentUser?.activeCompanyId
    );
  } catch (error: any) {
    return handleError(error);
  }
};

export const forceRenewal = async (
  _: any,
  args: { subscriptionId: string },
  context: ContextProps
) => {
  try {
    const service = new SubscriptionService(
      context.em,
      context.paymentProcessor
    );
    return await service.forceRenewal(
      args.subscriptionId,
      context.currentUser.id,
      context.currentUser?.activeCompanyId
    );
  } catch (error: any) {
    return handleError(error);
  }
};

export const extendSubscriptionPeriod = async (
  _: any,
  args: { subscriptionId: string; days: number; reason: string },
  context: ContextProps
) => {
  try {
    const service = new SubscriptionService(
      context.em,
      context.paymentProcessor
    );
    return await service.extendPeriod(
      args.subscriptionId,
      args.days,
      context.currentUser.id,
      args.reason,
      context.currentUser?.activeCompanyId
    );
  } catch (error: any) {
    return handleError(error);
  }
};

export const applySubscriptionCredit = async (
  _: any,
  args: { subscriptionId: string; amountInCents: number; reason: string },
  context: ContextProps
) => {
  try {
    const service = new SubscriptionService(
      context.em,
      context.paymentProcessor
    );
    return await service.applyCredit(
      args.subscriptionId,
      args.amountInCents,
      context.currentUser.id,
      args.reason,
      context.currentUser?.activeCompanyId
    );
  } catch (error: any) {
    return handleError(error);
  }
};

export const adjustSessionCredits = async (
  _: any,
  args: { subscriptionId: string; delta: number; reason: string },
  context: ContextProps
) => {
  try {
    const service = new SubscriptionService(
      context.em,
      context.paymentProcessor
    );
    return await service.adjustSessionCredits(
      args,
      context.currentUser.id,
      context.currentUser?.activeCompanyId
    );
  } catch (error: any) {
    return handleError(error);
  }
};

// ═══════════════════════════════════════════
// CAMPOS DERIVADOS
// ═══════════════════════════════════════════

const periods = (subscription: Subscription, _: any, context: ContextProps) =>
  new SubscriptionPeriodService(context.em).listPeriods(subscription);

const periodCount = (
  subscription: Subscription,
  _: any,
  context: ContextProps
) =>
  new SubscriptionPeriodService(context.em).countStartedPeriods(subscription);

const scheduledPeriod = (
  subscription: Subscription,
  _: any,
  context: ContextProps
) => new SubscriptionPeriodService(context.em).getScheduledPeriod(subscription);

// Entre el cambio de periodo y el paso del cron, las fechas guardadas son aún
// las del periodo anterior.
const currentPeriodDates = (
  subscription: Subscription,
  context: ContextProps
) =>
  new SubscriptionPeriodService(context.em).getCurrentPeriodDates(subscription);

const currentPeriodStart = async (
  subscription: Subscription,
  _: any,
  context: ContextProps
) => (await currentPeriodDates(subscription, context)).start;

const currentPeriodEnd = async (
  subscription: Subscription,
  _: any,
  context: ContextProps
) => (await currentPeriodDates(subscription, context)).end;

const daysUntilRenewal = async (
  subscription: Subscription,
  _: any,
  context: ContextProps
) => {
  const { end } = await currentPeriodDates(subscription, context);
  return daysUntil(end);
};

// ═══════════════════════════════════════════
// EXPORT
// ═══════════════════════════════════════════

export const subscriptionResolvers = {
  Subscription: {
    periods,
    periodCount,
    scheduledPeriod,
    currentPeriodStart,
    currentPeriodEnd,
    daysUntilRenewal,
  },
  SubscriptionPeriod: {
    invoiceId: (period: SubscriptionPeriod) => period.invoice?.id ?? null,
  },
  Query: {
    getSubscription: withPermissions(
      subcriptionsPermissions.READ,
      getSubscription
    ),
    listUserSubscriptions: withPermissions(
      usersPermissions.READ,
      listUserSubscriptions
    ),
    getActiveSubscription,
    getFutureSubscriptions,
    getSubscriptionsStats: withPermissions(
      plansPermissions.CREATE_UPDATE_DELETE,
      getSubscriptionsStats
    ),
    getSubscriptionHistory: withPermissions(
      subcriptionsPermissions.READ,
      getSubscriptionHistory
    ),
  },
  Mutation: {
    // Usuario
    createSubscription,
    changePlan,
    updateSubscription,
    cancelSubscription,
    pauseSubscription,
    resumeSubscription,
    reactivateSubscription,
    updatePaymentMethodAndRetry,
    // Admin
    radicalCancelSubscription: withPermissions(
      plansPermissions.CREATE_UPDATE_DELETE,
      radicalCancelSubscription
    ),
    annulScheduledPeriod: withPermissions(
      plansPermissions.CREATE_UPDATE_DELETE,
      annulScheduledPeriod
    ),
    undoSubscriptionCancellation: withPermissions(
      plansPermissions.CREATE_UPDATE_DELETE,
      undoSubscriptionCancellation
    ),
    adminOverrideSubscription: withPermissions(
      plansPermissions.CREATE_UPDATE_DELETE,
      adminOverrideSubscription
    ),
    forceRenewal: withPermissions(
      plansPermissions.CREATE_UPDATE_DELETE,
      forceRenewal
    ),
    extendSubscriptionPeriod: withPermissions(
      plansPermissions.CREATE_UPDATE_DELETE,
      extendSubscriptionPeriod
    ),
    applySubscriptionCredit: withPermissions(
      plansPermissions.CREATE_UPDATE_DELETE,
      applySubscriptionCredit
    ),
    adjustSessionCredits: withPermissions(
      plansPermissions.CREATE_UPDATE_DELETE,
      adjustSessionCredits
    ),
  },
};
