import { PaymentMethodStatus } from '../../entities/PaymentMethod';
import { Plan, PlanInterval } from '../../entities/Plan';
import { Subscription, SubscriptionStatus } from '../../entities/Subscription';
import { User } from '../../entities/User';
import { SubscriptionService } from '../subscription.service';

/**
 * Fechas de periodo que deja cada operación pública de SubscriptionService.
 * Las esperadas son literales: si alguna cambia, ha cambiado el comportamiento.
 */
describe('SubscriptionService — period dates left by each operation', () => {
  const NOW = new Date(2026, 2, 10, 15, 30);
  const TODAY = new Date(2026, 2, 10);
  const START = new Date(2026, 1, 20);
  const END = new Date(2026, 2, 20);

  const FREE_PLAN: any = {
    id: 'plan-free',
    name: 'Cash membership',
    amount: 0,
    currency: 'eur',
    interval: PlanInterval.MONTH,
    intervalCount: 1,
    isActive: true,
    company: { id: 'comp-1' },
  };
  const PAID_PLAN: any = {
    ...FREE_PLAN,
    id: 'plan-paid',
    name: 'Premium',
    amount: 5000,
  };
  const WEEKLY_PLAN: any = {
    ...FREE_PLAN,
    id: 'plan-weekly',
    name: 'Two weeks',
    interval: PlanInterval.WEEK,
    intervalCount: 2,
  };

  let service: SubscriptionService;
  let mockEm: any;
  let subscription: any;
  let targetPlan: any;
  /** Resultado de cada `find`, según lo que se busque. */
  let found: (where: any) => any[];

  function buildSubscription(overrides: Record<string, any> = {}) {
    return {
      id: 'sub-1',
      status: SubscriptionStatus.ACTIVE,
      isActive: true,
      company: 'comp-1',
      plan: FREE_PLAN,
      user: { id: 'user-1' },
      customer: { id: 'cust-1' },
      defaultPaymentMethod: {
        id: 'pm-1',
        externalToken: 'tok',
        status: PaymentMethodStatus.ACTIVE,
      },
      currentPeriodStart: START,
      currentPeriodEnd: END,
      nextBillingDate: END,
      failedPaymentAttempts: 0,
      metadata: {},
      ...overrides,
    };
  }

  function expectPeriod(start: Date, end: Date, nextBillingDate: any = end) {
    expect(subscription.currentPeriodStart).toEqual(start);
    expect(subscription.currentPeriodEnd).toEqual(end);
    expect(subscription.nextBillingDate).toEqual(nextBillingDate);
  }

  function chargeWill(status: 'succeeded' | 'failed') {
    (service as any).invoiceService.createForSubscription = jest
      .fn()
      .mockResolvedValue({ id: 'inv-1' });
    (service as any).invoiceService.markAsPaid = jest.fn();
    (service as any).transactionService.createCharge = jest
      .fn()
      .mockResolvedValue({ transaction: { status } });
    (service as any).notifyPaymentFailed = jest.fn();
  }

  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(NOW.getTime());
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});

    subscription = buildSubscription();
    targetPlan = FREE_PLAN;
    found = () => [];

    mockEm = {
      findOne: jest.fn(async (entity: any) => {
        if (entity === Subscription) return subscription;
        if (entity === Plan) return targetPlan;
        if (entity === User) return { id: 'user-1' };
        return null;
      }),
      find: jest.fn(async (entity: any, where: any) =>
        entity === Subscription ? found(where) : []
      ),
      create: jest.fn((_entity: any, data: any) => ({ ...data })),
      persist: jest.fn(),
      flush: jest.fn(async () => {}),
      transactional: jest.fn(async (work: any) => work(mockEm)),
      refresh: jest.fn(async () => {}),
    };

    service = new SubscriptionService(mockEm, {} as any);
    (service as any).customerService.getOrCreateCustomer = jest
      .fn()
      .mockResolvedValue({ id: 'cust-1' });
    (service as any).getDefaultPaymentMethod = jest
      .fn()
      .mockResolvedValue(null);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  const createInput = {
    userId: 'user-1',
    planId: 'plan-free',
    companyId: 'comp-1',
  };

  it('a new subscription runs one plan interval from today', async () => {
    const response: any = await service.createSubscription(createInput);

    subscription = response.subscription;
    expectPeriod(TODAY, new Date(2026, 3, 10));
  });

  it('a new subscription with a trial ends its period with the trial', async () => {
    const response: any = await service.createSubscription({
      ...createInput,
      trialPeriodDays: 7,
    });

    subscription = response.subscription;
    expectPeriod(TODAY, new Date(2026, 2, 17));
  });

  it('moving a future subscription moves its period', async () => {
    subscription = buildSubscription({
      currentPeriodStart: new Date(2026, 3, 1),
      currentPeriodEnd: new Date(2026, 4, 1),
    });
    found = () => [subscription];

    await service.createSubscription({
      ...createInput,
      startDate: new Date(2026, 3, 5),
    });

    expectPeriod(new Date(2026, 3, 5), new Date(2026, 4, 5));
  });

  it('moving a future subscription with a trial moves the trial too', async () => {
    subscription = buildSubscription({
      status: SubscriptionStatus.TRIALING,
      currentPeriodStart: new Date(2026, 3, 1),
      currentPeriodEnd: new Date(2026, 3, 8),
      trialStart: new Date(2026, 3, 1),
      trialEnd: new Date(2026, 3, 8),
    });
    found = () => [subscription];

    await service.createSubscription({
      ...createInput,
      startDate: new Date(2026, 3, 5),
    });

    expectPeriod(new Date(2026, 3, 5), new Date(2026, 3, 12));
    expect(subscription.trialStart).toEqual(new Date(2026, 3, 5));
    expect(subscription.trialEnd).toEqual(new Date(2026, 3, 12));
  });

  it('resuming a paused subscription starts a period now', async () => {
    subscription.status = SubscriptionStatus.PAUSED;

    await service.resumeSubscription('sub-1');

    expectPeriod(NOW, new Date(2026, 3, 10, 15, 30));
  });

  it('reactivating a live external subscription starts a period now', async () => {
    subscription.status = SubscriptionStatus.PAST_DUE;

    await service.reactivateSubscription('sub-1');

    expectPeriod(NOW, new Date(2026, 3, 10, 15, 30));
  });

  it('reactivating a paid subscription keeps the period opened before charging', async () => {
    subscription = buildSubscription({
      plan: PAID_PLAN,
      status: SubscriptionStatus.CANCELED,
    });
    chargeWill('succeeded');

    await service.reactivateSubscription('sub-1');

    expect(subscription.status).toBe(SubscriptionStatus.ACTIVE);
    expectPeriod(NOW, new Date(2026, 3, 10, 15, 30));
  });

  it('a successful renewal charge starts a period today', async () => {
    subscription.plan = PAID_PLAN;
    chargeWill('succeeded');

    await service.forceRenewal('sub-1', 'admin-1');

    expectPeriod(TODAY, new Date(2026, 3, 10));
  });

  it('a renewal fully covered by credit starts a period today', async () => {
    subscription = buildSubscription({
      plan: PAID_PLAN,
      metadata: { pendingCredit: 5000 },
    });
    chargeWill('failed'); // no debe llegar a cobrarse

    await service.forceRenewal('sub-1', 'admin-1');

    expectPeriod(TODAY, new Date(2026, 3, 10));
  });

  it('a failed renewal charge leaves the period as it was', async () => {
    subscription.plan = PAID_PLAN;
    chargeWill('failed');

    await service.forceRenewal('sub-1', 'admin-1');

    expectPeriod(START, END, new Date(2026, 2, 13, 15, 30));
  });

  it('the billing cycle turns an expired trial into a regular period', async () => {
    subscription = buildSubscription({
      plan: PAID_PLAN,
      status: SubscriptionStatus.TRIALING,
      trialStart: START,
      trialEnd: TODAY,
    });
    chargeWill('succeeded');
    found = where =>
      where.status === SubscriptionStatus.TRIALING ? [subscription] : [];

    await service.processBillingCycle();

    expectPeriod(NOW, new Date(2026, 3, 10, 15, 30));
  });

  it('extending pushes the end and the next charge', async () => {
    await service.extendPeriod('sub-1', 5, 'admin-1', 'gym closed');

    expectPeriod(START, new Date(2026, 2, 25));
  });

  it('changing plan recalculates the end from the same start', async () => {
    targetPlan = WEEKLY_PLAN;

    await service.changePlan({
      subscriptionId: 'sub-1',
      newPlanId: 'plan-weekly',
    });

    expect(subscription.plan).toBe(WEEKLY_PLAN);
    expectPeriod(START, new Date(2026, 2, 6));
  });

  it('an admin override of the end leaves the next charge alone', async () => {
    await service.adminOverride({
      subscriptionId: 'sub-1',
      currentPeriodEnd: new Date(2026, 2, 28),
      reason: 'agreed',
      adminId: 'admin-1',
    });

    expectPeriod(START, new Date(2026, 2, 28), END);
  });

  it('a radical cancellation ends the period now', async () => {
    await service.radicalCancelSubscription(
      { subscriptionId: 'sub-1', reason: 'fraud' },
      'admin-1'
    );

    expect(subscription.currentPeriodStart).toEqual(START);
    expect(subscription.currentPeriodEnd).toEqual(NOW);
    expect(subscription.nextBillingDate).toBeUndefined();
  });
});
