import { PaymentMethodStatus } from '../../entities/PaymentMethod';
import { PlanInterval } from '../../entities/Plan';
import {
  Subscription,
  SubscriptionClosingReason,
  SubscriptionStatus,
} from '../../entities/Subscription';
import { BAD_REQUEST_ERRORS } from '../../utils/errors.util';
import { SubscriptionService } from '../subscription.service';

jest.mock('../notification.service', () => ({
  NotificationService: jest.fn().mockImplementation(() => ({
    sendToUser: jest.fn(async () => {}),
  })),
}));

/** Evalúa el subconjunto de filtros de MikroORM que usa el ciclo de billing. */
function matches(value: any, condition: any): boolean {
  if (condition instanceof Date)
    return value?.getTime() === condition.getTime();
  if (condition === null || typeof condition !== 'object') {
    return value === condition;
  }
  return Object.entries(condition).every(([key, expected]: [string, any]) => {
    switch (key) {
      case '$or':
        return expected.some((option: any) => matches(value, option));
      case '$in':
        return expected.includes(value);
      case '$ne':
        return value !== expected;
      case '$gt':
        return value > expected;
      case '$lte':
        return value !== undefined && value !== null && value <= expected;
      default:
        if (key.startsWith('$')) throw new Error(`Unsupported operator ${key}`);
        return matches(value?.[key], expected);
    }
  });
}

/**
 * Por qué terminó una suscripción, y que un **External Plan** nunca se renueva
 * solo (ADR 0007). El EntityManager evalúa de verdad los filtros del cron: qué
 * suscripciones selecciona es justo lo que se está comprobando.
 */
describe('SubscriptionService — why a subscription ended', () => {
  const NOW = new Date(2026, 2, 10, 2, 0);
  const START = new Date(2026, 1, 9);
  const ENDED = new Date(2026, 2, 9);
  const LIVE_END = new Date(2026, 2, 20);

  const EXTERNAL_PLAN: any = {
    id: 'plan-external',
    name: 'Cash membership',
    amount: 0,
    currency: 'eur',
    interval: PlanInterval.MONTH,
    intervalCount: 1,
  };
  const CHARGED_PLAN: any = { ...EXTERNAL_PLAN, id: 'plan-paid', amount: 5000 };

  let service: SubscriptionService;
  let subscription: any;

  function hold(overrides: Record<string, any> = {}) {
    subscription = {
      id: 'sub-1',
      status: SubscriptionStatus.ACTIVE,
      isActive: true,
      company: 'comp-1',
      plan: EXTERNAL_PLAN,
      user: { id: 'user-1' },
      customer: { id: 'cust-1' },
      defaultPaymentMethod: {
        id: 'pm-1',
        externalToken: 'tok',
        status: PaymentMethodStatus.ACTIVE,
      },
      currentPeriodStart: START,
      currentPeriodEnd: ENDED,
      nextBillingDate: ENDED,
      cancelAtPeriodEnd: true,
      failedPaymentAttempts: 0,
      metadata: {},
      ...overrides,
    };
  }

  const historyEvents = () =>
    (subscription.metadata.history ?? []).map((entry: any) => entry.event);

  const radicalCancel = () =>
    service.radicalCancelSubscription(
      { subscriptionId: 'sub-1', reason: 'fraud' },
      'admin-1'
    );

  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(NOW.getTime());
    jest.spyOn(console, 'log').mockImplementation(() => {});
    hold();

    const em: any = {
      findOne: jest.fn(async (entity: any) =>
        entity === Subscription ? subscription : null
      ),
      find: jest.fn(async (entity: any, where: any) =>
        entity === Subscription && matches(subscription, where)
          ? [subscription]
          : []
      ),
      create: jest.fn((_entity: any, data: any) => ({ ...data })),
      persist: jest.fn(),
      flush: jest.fn(async () => {}),
      transactional: jest.fn(async (work: any) => work(em)),
      refresh: jest.fn(async () => {}),
    };
    service = new SubscriptionService(em, {} as any);
    (service as any).invoiceService.createForSubscription = jest
      .fn()
      .mockResolvedValue({ id: 'inv-1' });
    (service as any).invoiceService.markAsPaid = jest.fn();
    (service as any).transactionService.createCharge = jest
      .fn()
      .mockResolvedValue({ transaction: { status: 'succeeded' } });
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  describe('closing reason', () => {
    it('is EXPIRED when the period simply ran out', async () => {
      await service.processBillingCycle();

      expect(subscription.status).toBe(SubscriptionStatus.CANCELED);
      expect(subscription.closingReason).toBe(
        SubscriptionClosingReason.EXPIRED
      );
    });

    it('is EXPIRED for a Session Pack, credits exhausted or not', async () => {
      hold({
        plan: { ...EXTERNAL_PLAN, sessionCount: 10 },
        creditsTotal: 10,
        creditsUsed: 10,
      });

      await service.processBillingCycle();

      expect(subscription.closingReason).toBe(
        SubscriptionClosingReason.EXPIRED
      );
    });

    it('is EXPIRED when an unpaid subscription reaches its end', async () => {
      hold({ plan: CHARGED_PLAN, status: SubscriptionStatus.PAST_DUE });

      await service.processBillingCycle();

      expect(subscription.status).toBe(SubscriptionStatus.CANCELED);
      expect(subscription.closingReason).toBe(
        SubscriptionClosingReason.EXPIRED
      );
    });

    it('is RADICAL_CANCELLATION when an administrator cut it short', async () => {
      hold({ currentPeriodEnd: LIVE_END });

      await radicalCancel();

      expect(subscription.closingReason).toBe(
        SubscriptionClosingReason.RADICAL_CANCELLATION
      );
    });

    it('is ANNULLED when a Future Subscription never got to start', async () => {
      hold({
        currentPeriodStart: LIVE_END,
        currentPeriodEnd: new Date(2026, 3, 20),
      });

      await radicalCancel();

      expect(subscription.closingReason).toBe(
        SubscriptionClosingReason.ANNULLED
      );
    });

    it('survives later billing cycles, as does the date it ended', async () => {
      hold({ currentPeriodEnd: LIVE_END });
      await radicalCancel();

      jest.setSystemTime(new Date(2026, 2, 12, 2, 0).getTime());
      await service.processBillingCycle();

      expect(subscription.closingReason).toBe(
        SubscriptionClosingReason.RADICAL_CANCELLATION
      );
      expect(subscription.endedAt).toEqual(NOW);
      expect(historyEvents()).toEqual(['radical_canceled']);
    });

    it('is cleared when a platform-charged subscription is reactivated', async () => {
      hold({
        plan: CHARGED_PLAN,
        status: SubscriptionStatus.CANCELED,
        closingReason: SubscriptionClosingReason.EXPIRED,
      });

      await service.reactivateSubscription('sub-1');

      expect(subscription.status).toBe(SubscriptionStatus.ACTIVE);
      expect(subscription.closingReason).toBeUndefined();
    });

    it('is cleared when an administrator overrides the status', async () => {
      hold({
        status: SubscriptionStatus.CANCELED,
        closingReason: SubscriptionClosingReason.RADICAL_CANCELLATION,
      });

      await service.adminOverride({
        subscriptionId: 'sub-1',
        status: SubscriptionStatus.ACTIVE,
        reason: 'canceled by mistake',
        adminId: 'admin-1',
      });

      expect(subscription.closingReason).toBeUndefined();
    });
  });

  describe('an External Plan never renews by itself', () => {
    it.each([
      SubscriptionStatus.ACTIVE,
      SubscriptionStatus.TRIALING,
      SubscriptionStatus.PAUSED,
    ])(
      'closes when its period ends from %s, even if set to renew',
      async status => {
        hold({ status, cancelAtPeriodEnd: false, trialEnd: ENDED });

        await service.processBillingCycle();

        expect(subscription.status).toBe(SubscriptionStatus.CANCELED);
        expect(subscription.closingReason).toBe(
          SubscriptionClosingReason.EXPIRED
        );
        expect(subscription.currentPeriodEnd).toEqual(ENDED);
        expect(historyEvents()).toEqual(['canceled']);
      }
    );

    it('is left untouched while its period runs, whatever its billing date', async () => {
      hold({ currentPeriodEnd: LIVE_END, cancelAtPeriodEnd: false });

      await service.processBillingCycle();

      expect(subscription.status).toBe(SubscriptionStatus.ACTIVE);
      expect(subscription.currentPeriodEnd).toEqual(LIVE_END);
      expect(historyEvents()).toEqual([]);
    });

    it('does not open a period when a trial ends before an extended period', async () => {
      hold({
        status: SubscriptionStatus.TRIALING,
        trialEnd: ENDED,
        currentPeriodEnd: LIVE_END,
        nextBillingDate: LIVE_END,
      });

      await service.processBillingCycle();

      expect(subscription.currentPeriodStart).toEqual(START);
      expect(subscription.currentPeriodEnd).toEqual(LIVE_END);
    });

    it('refuses a forced renewal', async () => {
      hold({ currentPeriodEnd: LIVE_END });

      await expect(service.forceRenewal('sub-1', 'admin-1')).rejects.toThrow(
        BAD_REQUEST_ERRORS.EXTERNAL_PLAN_CANNOT_FORCE_RENEWAL
      );
      expect(historyEvents()).toEqual([]);
    });

    it.each([SubscriptionStatus.CANCELED, SubscriptionStatus.UNPAID])(
      'refuses reactivation once closed (%s)',
      async status => {
        hold({ status });

        await expect(service.reactivateSubscription('sub-1')).rejects.toThrow(
          BAD_REQUEST_ERRORS.CANNOT_REACTIVATE_EXTERNAL_PLAN
        );
        expect(subscription.status).toBe(status);
        expect(subscription.currentPeriodEnd).toEqual(ENDED);
      }
    );
  });

  it('still renews a platform-charged plan that is due', async () => {
    hold({ plan: CHARGED_PLAN, cancelAtPeriodEnd: false });

    await service.processBillingCycle();

    expect(subscription.status).toBe(SubscriptionStatus.ACTIVE);
    expect(subscription.closingReason).toBeUndefined();
    expect(subscription.currentPeriodEnd).toEqual(new Date(2026, 3, 10));
    expect(historyEvents()).toEqual(['renewed']);
  });
});
