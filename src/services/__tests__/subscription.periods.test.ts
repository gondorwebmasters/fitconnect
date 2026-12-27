import { PaymentMethodStatus } from '../../entities/PaymentMethod';
import { Plan, PlanInterval } from '../../entities/Plan';
import { Subscription, SubscriptionStatus } from '../../entities/Subscription';
import {
  SubscriptionPeriod,
  SubscriptionPeriodOrigin,
} from '../../entities/SubscriptionPeriod';
import { User } from '../../entities/User';
import { SubscriptionService } from '../subscription.service';

/**
 * Los **Subscription Periods** que deja cada operación pública de
 * SubscriptionService. El `EntityManager` guarda en memoria los periodos que se
 * persisten; las fechas esperadas son literales.
 */
describe('SubscriptionService — Subscription Periods left by each operation', () => {
  const NOW = new Date(2026, 2, 10, 15, 30);
  const TODAY = new Date(2026, 2, 10);
  const IN_A_MONTH = new Date(2026, 3, 10);
  const START = new Date(2026, 1, 20);
  const END = new Date(2026, 2, 20);

  let service: SubscriptionService;
  let stored: any[];
  let subscription: any;
  let targetPlan: any;
  let externalPlan: any;
  let paidPlan: any;
  let found: (where: any) => any[];

  function buildSubscription(overrides: Record<string, any> = {}) {
    return {
      id: 'sub-1',
      status: SubscriptionStatus.ACTIVE,
      isActive: true,
      company: 'comp-1',
      plan: externalPlan,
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

  /** Deja la suscripción con un periodo ya registrado que coincide con ella. */
  function given(overrides: Record<string, any> = {}, period: any = {}) {
    subscription = buildSubscription(overrides);
    stored = [
      {
        subscription,
        periodStart: subscription.currentPeriodStart,
        periodEnd: subscription.currentPeriodEnd,
        origin: SubscriptionPeriodOrigin.SIGNUP,
        referencePrice: subscription.plan.amount === 0 ? 3000 : null,
        ...period,
      },
    ];
  }

  function periods() {
    return [...stored]
      .sort((a, b) => a.periodStart.getTime() - b.periodStart.getTime())
      .map(p => ({
        start: p.periodStart,
        end: p.periodEnd,
        origin: p.origin,
        referencePrice: p.referencePrice ?? null,
        invoice: p.invoice?.id ?? null,
      }));
  }

  /** El periodo en curso dice lo mismo que las fechas de la suscripción. */
  function expectLastPeriodMatchesSubscription(sub = subscription) {
    const last = periods().at(-1)!;
    expect(last.start).toEqual(sub.currentPeriodStart);
    expect(last.end).toEqual(sub.currentPeriodEnd);
  }

  function chargeWill(...results: ('succeeded' | 'failed')[]) {
    let invoices = 0;
    (service as any).invoiceService.createForSubscription = jest.fn(
      async () => ({ id: `inv-${++invoices}` })
    );
    (service as any).invoiceService.markAsPaid = jest.fn();
    const createCharge = jest.fn();
    results.forEach(status =>
      createCharge.mockResolvedValueOnce({ transaction: { status } })
    );
    (service as any).transactionService.createCharge = createCharge;
    (service as any).notifyPaymentFailed = jest.fn();
  }

  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(NOW.getTime());

    externalPlan = {
      id: 'plan-external',
      name: 'Cash membership',
      amount: 0,
      currency: 'eur',
      interval: PlanInterval.MONTH,
      intervalCount: 1,
      isActive: true,
      metadata: { price: 3000 },
      company: { id: 'comp-1' },
    };
    paidPlan = {
      ...externalPlan,
      id: 'plan-paid',
      name: 'Premium',
      amount: 5000,
      metadata: {},
    };

    stored = [];
    subscription = null;
    targetPlan = externalPlan;
    found = () => [];

    const mockEm: any = {
      findOne: jest.fn(async (entity: any) => {
        if (entity === Subscription) return subscription;
        if (entity === Plan) return targetPlan;
        if (entity === User) return { id: 'user-1' };
        return null;
      }),
      find: jest.fn(async (entity: any, where: any) => {
        if (entity === Subscription) return found(where);
        if (entity === SubscriptionPeriod) {
          return stored.filter(p => p.subscription === where.subscription);
        }
        return [];
      }),
      create: jest.fn((entity: any, data: any) => ({
        __entity: entity,
        ...data,
      })),
      persist: jest.fn((item: any) => {
        if (item.__entity === SubscriptionPeriod) stored.push(item);
      }),
      remove: jest.fn((item: any) => {
        stored = stored.filter(p => p !== item);
      }),
      flush: jest.fn(async () => {}),
      transactional: jest.fn(async (work: any) => work(mockEm)),
      refresh: jest.fn(async () => {}),
    };

    service = new SubscriptionService(mockEm, {} as any);
    (service as any).customerService.getOrCreateCustomer = jest
      .fn()
      .mockResolvedValue({ id: 'cust-1' });
    (service as any).getDefaultPaymentMethod = jest.fn().mockResolvedValue({
      id: 'pm-1',
      externalToken: 'tok',
      status: PaymentMethodStatus.ACTIVE,
    });
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  async function create(input: Record<string, any> = {}) {
    const response: any = await service.createSubscription({
      userId: 'user-1',
      planId: 'plan',
      companyId: 'comp-1',
      ...input,
    });
    return response.subscription;
  }

  describe('creating', () => {
    it('a signup records exactly one period with the Reference Price', async () => {
      await create();

      expect(periods()).toEqual([
        {
          start: TODAY,
          end: IN_A_MONTH,
          origin: 'signup',
          referencePrice: 3000,
          invoice: null,
        },
      ]);
    });

    it('a backdated subscription records its period as backdated', async () => {
      await create({ startDate: new Date(2026, 1, 25) });

      expect(periods()).toEqual([
        {
          start: new Date(2026, 1, 25),
          end: new Date(2026, 2, 25),
          origin: 'backdated',
          referencePrice: 3000,
          invoice: null,
        },
      ]);
    });

    it('a Future Subscription records the period it has scheduled', async () => {
      await create({ startDate: new Date(2026, 3, 1) });

      expect(periods()).toEqual([
        {
          start: new Date(2026, 3, 1),
          end: new Date(2026, 4, 1),
          origin: 'signup',
          referencePrice: 3000,
          invoice: null,
        },
      ]);
    });

    it('a trial of a platform-charged plan records its access without invoice', async () => {
      targetPlan = paidPlan;
      await create({ trialPeriodDays: 7 });

      expect(periods()).toEqual([
        {
          start: TODAY,
          end: new Date(2026, 2, 17),
          origin: 'signup',
          referencePrice: null,
          invoice: null,
        },
      ]);
    });

    it('a charged signup records one period linked to its invoice', async () => {
      targetPlan = paidPlan;
      chargeWill('succeeded');
      const created = await create();

      expect(periods()).toEqual([
        {
          start: TODAY,
          end: IN_A_MONTH,
          origin: 'signup',
          referencePrice: null,
          invoice: 'inv-1',
        },
      ]);
      expectLastPeriodMatchesSubscription(created);
    });

    it('a signup whose charge fails grants no access and records no period', async () => {
      targetPlan = paidPlan;
      chargeWill('failed');
      await create();

      expect(periods()).toEqual([]);
    });

    it('an External Plan without a price keeps no Reference Price', async () => {
      externalPlan.metadata = {};
      await create();

      expect(periods()[0].referencePrice).toBeNull();
    });

    it('changing the price of the plan later does not rewrite the period', async () => {
      await create();
      externalPlan.metadata.price = 9900;

      expect(periods()[0].referencePrice).toBe(3000);
    });
  });

  describe('charging', () => {
    it('a successful renewal adds a period linked to its invoice', async () => {
      given(
        {
          plan: paidPlan,
          currentPeriodStart: new Date(2026, 1, 10),
          currentPeriodEnd: TODAY,
        },
        { invoice: { id: 'inv-0' } }
      );
      chargeWill('succeeded');

      await service.forceRenewal('sub-1', 'admin-1');

      expect(periods()).toEqual([
        {
          start: new Date(2026, 1, 10),
          end: TODAY,
          origin: 'signup',
          referencePrice: null,
          invoice: 'inv-0',
        },
        {
          start: TODAY,
          end: IN_A_MONTH,
          origin: 'renewal',
          referencePrice: null,
          invoice: 'inv-1',
        },
      ]);
      expectLastPeriodMatchesSubscription();
    });

    it('renewing before the end leaves no overlap', async () => {
      given({ plan: paidPlan });
      chargeWill('succeeded');

      await service.forceRenewal('sub-1', 'admin-1');

      expect(periods().map(p => [p.start, p.end])).toEqual([
        [START, TODAY],
        [TODAY, IN_A_MONTH],
      ]);
    });

    it('a renewal covered by credit is linked to its invoice too', async () => {
      given({ plan: paidPlan, metadata: { pendingCredit: 5000 } });
      chargeWill();

      await service.forceRenewal('sub-1', 'admin-1');

      expect(periods().at(-1)!.invoice).toBe('inv-1');
    });

    it('a failed renewal leaves the periods as they were', async () => {
      given({ plan: paidPlan });
      const before = periods();
      chargeWill('failed');

      await service.forceRenewal('sub-1', 'admin-1');

      expect(periods()).toEqual(before);
    });

    it('the end of a trial opens a period and its charge is linked to it', async () => {
      given({
        plan: paidPlan,
        status: SubscriptionStatus.TRIALING,
        trialStart: new Date(2026, 2, 3),
        trialEnd: TODAY,
        currentPeriodStart: new Date(2026, 2, 3),
        currentPeriodEnd: TODAY,
      });
      found = where =>
        where.status === SubscriptionStatus.TRIALING ? [subscription] : [];
      chargeWill('succeeded');

      await service.processBillingCycle();

      expect(periods()).toHaveLength(2);
      expect(periods()[1]).toMatchObject({
        origin: 'renewal',
        invoice: 'inv-1',
      });
      expectLastPeriodMatchesSubscription();
    });
  });

  describe('reactivating and resuming', () => {
    const lapsed = {
      status: SubscriptionStatus.CANCELED,
      currentPeriodStart: new Date(2026, 0, 1),
      currentPeriodEnd: new Date(2026, 1, 1),
    };

    it('a paid reactivation records its period with the invoice', async () => {
      given({ ...lapsed, plan: paidPlan });
      chargeWill('succeeded');

      await service.reactivateSubscription('sub-1');

      expect(periods()).toHaveLength(2);
      expect(periods()[1]).toMatchObject({
        origin: 'renewal',
        invoice: 'inv-1',
      });
      expectLastPeriodMatchesSubscription();
    });

    it('a reactivation whose charge fails records nothing until one succeeds', async () => {
      given({ ...lapsed, plan: paidPlan });
      chargeWill('failed', 'succeeded');

      await service.reactivateSubscription('sub-1');
      expect(periods()).toHaveLength(1);

      jest.setSystemTime(new Date(2026, 2, 12, 9, 0).getTime());
      (service as any).getPaymentMethodOrFail = jest
        .fn()
        .mockResolvedValue(subscription.defaultPaymentMethod);
      await service.updatePaymentMethodAndRetry('sub-1', 'pm-1');

      expect(periods()).toHaveLength(2);
      expect(periods()[1].start).toEqual(new Date(2026, 2, 12));
      expect(periods()[1].invoice).toBe('inv-2');
    });

    it('resuming an External Plan goes on with the same period', async () => {
      given({ status: SubscriptionStatus.PAUSED });

      await service.resumeSubscription('sub-1');

      expect(periods()).toEqual([
        {
          start: START,
          end: new Date(2026, 3, 10, 15, 30),
          origin: 'signup',
          referencePrice: 3000,
          invoice: null,
        },
      ]);
      // El acceso que da reanudar no cambia: uno completo desde ahora.
      expect(subscription).toMatchObject({
        currentPeriodStart: NOW,
        currentPeriodEnd: new Date(2026, 3, 10, 15, 30),
      });
    });

    it('pausing again after resuming adds no period either', async () => {
      given({ status: SubscriptionStatus.PAUSED });
      await service.resumeSubscription('sub-1');
      const later = new Date(2026, 2, 25, 9);
      jest.setSystemTime(later.getTime());

      await service.pauseSubscription('sub-1');
      await service.resumeSubscription('sub-1');

      expect(periods()).toMatchObject([
        { start: START, end: new Date(2026, 3, 25, 9) },
      ]);
    });

    it('resuming a charged plan opens another period, as before', async () => {
      given({ status: SubscriptionStatus.PAUSED, plan: paidPlan });

      await service.resumeSubscription('sub-1');

      expect(periods()).toMatchObject([
        { start: START, end: NOW, origin: 'signup' },
        { start: NOW, origin: 'renewal', referencePrice: null },
      ]);
      expectLastPeriodMatchesSubscription();
    });

    describe('what is done after resuming applies to that same period', () => {
      const RESUMED_END = new Date(2026, 3, 10, 15, 30);

      beforeEach(async () => {
        given({ status: SubscriptionStatus.PAUSED });
        await service.resumeSubscription('sub-1');
        jest.setSystemTime(new Date(2026, 2, 20, 12).getTime());
      });

      /** El acceso desde que se reanudó; el periodo, desde que empezó. */
      const expectSamePeriodUntil = (end: Date) => {
        expect(subscription.currentPeriodStart).toEqual(NOW);
        expect(subscription.currentPeriodEnd).toEqual(end);
        expect(periods()).toMatchObject([{ start: START, end }]);
      };

      it('extending', async () => {
        await service.extendPeriod('sub-1', 5, 'admin-1', 'gym closed');

        expectSamePeriodUntil(new Date(2026, 3, 15, 15, 30));
      });

      it('changing plan', async () => {
        targetPlan = {
          ...externalPlan,
          id: 'plan-yearly',
          interval: PlanInterval.YEAR,
          metadata: { price: 30000 },
        };

        await service.changePlan({
          subscriptionId: 'sub-1',
          newPlanId: 'plan-yearly',
        });

        expectSamePeriodUntil(new Date(2027, 2, 10, 15, 30));
        expect(periods()[0].referencePrice).toBe(30000);
      });

      it('a Radical Cancellation', async () => {
        await service.radicalCancelSubscription(
          { subscriptionId: 'sub-1', reason: 'fraud' },
          'admin-1'
        );

        expectSamePeriodUntil(new Date(2026, 2, 20, 12));
      });

      it('an administrator setting it active again', async () => {
        await service.adminOverride({
          subscriptionId: 'sub-1',
          status: SubscriptionStatus.ACTIVE,
          resetFailedAttempts: true,
          reason: 'check',
          adminId: 'admin-1',
        });

        expectSamePeriodUntil(RESUMED_END);
      });
    });

    it('resuming the same day it started does not count twice', async () => {
      given({
        status: SubscriptionStatus.PAUSED,
        currentPeriodStart: TODAY,
        currentPeriodEnd: IN_A_MONTH,
      });

      await service.resumeSubscription('sub-1');

      expect(periods()).toMatchObject([
        { start: TODAY, end: subscription.currentPeriodEnd },
      ]);
    });

    it('an administrator activating an unpaid signup records its period', async () => {
      subscription = buildSubscription({
        plan: paidPlan,
        status: SubscriptionStatus.INCOMPLETE,
      });

      await service.adminOverride({
        subscriptionId: 'sub-1',
        status: SubscriptionStatus.ACTIVE,
        currentPeriodEnd: new Date(2026, 2, 28),
        reason: 'paid at the desk',
        adminId: 'admin-1',
      });

      expect(periods()).toHaveLength(1);
      expectLastPeriodMatchesSubscription();
    });
  });

  describe('changing a period', () => {
    it('extending moves the end of the recorded period', async () => {
      given();
      await service.extendPeriod('sub-1', 5, 'admin-1', 'gym closed');

      expect(periods()).toMatchObject([
        { start: START, end: new Date(2026, 2, 25), referencePrice: 3000 },
      ]);
    });

    it('an admin override of the end moves the recorded period', async () => {
      given();
      await service.adminOverride({
        subscriptionId: 'sub-1',
        currentPeriodEnd: new Date(2026, 2, 28),
        reason: 'agreed',
        adminId: 'admin-1',
      });

      expect(periods()).toMatchObject([
        { start: START, end: new Date(2026, 2, 28) },
      ]);
    });

    it('changing plan keeps the period, with the end and price of the new plan', async () => {
      given();
      targetPlan = {
        ...externalPlan,
        id: 'plan-two-weeks',
        interval: PlanInterval.WEEK,
        intervalCount: 2,
        metadata: { price: 1800 },
      };

      await service.changePlan({
        subscriptionId: 'sub-1',
        newPlanId: 'plan-two-weeks',
      });

      expect(periods()).toEqual([
        {
          start: START,
          end: new Date(2026, 2, 6),
          origin: 'signup',
          referencePrice: 1800,
          invoice: null,
        },
      ]);
    });

    it('a period already charged is never also an estimate', async () => {
      given({ plan: paidPlan }, { invoice: { id: 'inv-0' } });

      await service.changePlan({
        subscriptionId: 'sub-1',
        newPlanId: 'plan-external',
      });

      expect(periods()).toMatchObject([
        { invoice: 'inv-0', referencePrice: null },
      ]);
    });

    it('moving a Future Subscription moves its period instead of adding one', async () => {
      given({
        currentPeriodStart: new Date(2026, 3, 1),
        currentPeriodEnd: new Date(2026, 4, 1),
      });
      found = () => [subscription];

      await create({ startDate: new Date(2026, 3, 5) });

      expect(periods()).toMatchObject([
        { start: new Date(2026, 3, 5), end: new Date(2026, 4, 5) },
      ]);
    });

    it('a Radical Cancellation ends the current period now', async () => {
      given();
      await service.radicalCancelSubscription(
        { subscriptionId: 'sub-1', reason: 'fraud' },
        'admin-1'
      );

      expect(periods()).toMatchObject([{ start: START, end: NOW }]);
    });

    it('a Radical Cancellation of a Future Subscription discards its period', async () => {
      given({
        currentPeriodStart: new Date(2026, 3, 1),
        currentPeriodEnd: new Date(2026, 4, 1),
      });
      await service.radicalCancelSubscription(
        { subscriptionId: 'sub-1', reason: 'mistake' },
        'admin-1'
      );

      expect(periods()).toEqual([]);
    });
  });
});
