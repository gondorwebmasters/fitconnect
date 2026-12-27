import { Plan, PlanInterval } from '../../entities/Plan';
import {
  Subscription,
  SubscriptionClosingReason,
  SubscriptionStatus,
} from '../../entities/Subscription';
import { SubscriptionPeriod } from '../../entities/SubscriptionPeriod';
import { User } from '../../entities/User';
import { BAD_REQUEST_ERRORS, CONFLICT_ERRORS } from '../../utils/errors.util';
import { EntitlementService } from '../entitlement.service';
import { PermissionService } from '../permission.service';
import { SubscriptionService } from '../subscription.service';

jest.mock('../notification.service', () => ({
  NotificationService: jest.fn().mockImplementation(() => ({
    sendToUser: jest.fn(async () => {}),
  })),
}));

/** Evalúa el subconjunto de filtros de MikroORM que usan estos servicios. */
function matches(value: any, condition: any): boolean {
  if (condition instanceof Date) {
    return value?.getTime() === condition.getTime();
  }
  if (condition === null || typeof condition !== 'object') {
    return value === condition || value?.id === condition;
  }
  if (condition.id !== undefined && typeof condition.id === 'string') {
    return (value?.id ?? value) === condition.id;
  }
  return Object.entries(condition).every(([key, expected]: [string, any]) => {
    switch (key) {
      case '$or':
        return expected.some((option: any) => matches(value, option));
      case '$some':
        return value.getItems().some((item: any) => matches(item, expected));
      case '$in':
        return expected.includes(value);
      case '$ne':
        return value !== expected;
      case '$gt':
        return !!value && value > expected;
      case '$gte':
        return !!value && value >= expected;
      case '$lte':
        return !!value && value <= expected;
      default:
        if (key.startsWith('$')) throw new Error(`Unsupported operator ${key}`);
        return matches(value?.[key], expected);
    }
  });
}

/**
 * **Renewal** de un **External Plan** sobre la misma suscripción (ADR 0007).
 * X es el fin del último periodo del miembro en ese plan. El `EntityManager`
 * guarda suscripciones y periodos en memoria y evalúa de verdad los filtros.
 */
describe('SubscriptionService — renewing at the end of the last period', () => {
  const NOW = new Date(2026, 2, 10, 15, 30);
  const START = new Date(2026, 1, 20);
  /** X de una suscripción vigente. */
  const X = new Date(2026, 2, 20);
  const X_PLUS_MONTH = new Date(2026, 3, 20);
  /** X de una suscripción ya acabada. */
  const PAST_X = new Date(2026, 2, 5);
  const PAST_START = new Date(2026, 1, 5);

  let em: any;
  let service: SubscriptionService;
  let subscriptions: any[];
  let stored: any[];
  let plan: any;
  let user: User;

  const collectionOf = (subscription: any) => {
    const getItems = () =>
      stored
        .filter(p => p.subscription === subscription)
        .sort((a, b) => a.periodStart - b.periodStart);
    const collection = { isInitialized: () => true, getItems };
    return { ...collection, load: async () => collection };
  };

  function attach(data: any) {
    const subscription = Object.assign(new Subscription(), data);
    subscription.periods = collectionOf(subscription);
    return subscription;
  }

  /** Una suscripción que el miembro ya tiene, con su periodo registrado. */
  function hold(overrides: Record<string, any> = {}): any {
    const subscription = attach({
      id: `sub-${subscriptions.length + 1}`,
      status: SubscriptionStatus.ACTIVE,
      company: { id: 'comp-1' },
      plan,
      user,
      customer: { id: 'cust-1' },
      currentPeriodStart: START,
      currentPeriodEnd: X,
      nextBillingDate: X,
      cancelAtPeriodEnd: true,
      failedPaymentAttempts: 0,
      creditsTotal: overrides.plan?.sessionCount ?? plan.sessionCount ?? null,
      metadata: {},
      ...overrides,
    });
    subscriptions.push(subscription);
    stored.push({
      subscription,
      periodStart: subscription.currentPeriodStart,
      periodEnd: subscription.currentPeriodEnd,
      origin: 'signup',
    });
    return subscription;
  }

  /** Acabada y cerrada por el cron, con un `endedAt` que no es de fiar. */
  const holdLapsed = (overrides: Record<string, any> = {}) =>
    hold({
      status: SubscriptionStatus.CANCELED,
      closingReason: SubscriptionClosingReason.EXPIRED,
      currentPeriodStart: PAST_START,
      currentPeriodEnd: PAST_X,
      endedAt: new Date(2026, 2, 9, 2),
      canceledAt: new Date(2026, 2, 9, 2),
      nextBillingDate: undefined,
      ...overrides,
    });

  const assign = async (startDate?: Date | string): Promise<any> =>
    service.createSubscription({
      userId: 'user-1',
      planId: plan.id,
      companyId: 'comp-1',
      startDate,
    });

  const periodsOf = (subscription: any) =>
    collectionOf(subscription)
      .getItems()
      .map(p => [p.periodStart, p.periodEnd]);

  const at = (date: Date) => jest.setSystemTime(date.getTime());

  const hasAccess = async () =>
    (await new EntitlementService(em).findLiveSubscriptions('user-1', 'comp-1'))
      .length > 0;

  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(NOW.getTime());
    jest.spyOn(console, 'log').mockImplementation(() => {});

    user = Object.assign(new User({} as any), { id: 'user-1' });
    plan = {
      id: 'plan-monthly',
      name: 'Cash membership',
      amount: 0,
      currency: 'eur',
      interval: PlanInterval.MONTH,
      intervalCount: 1,
      isActive: true,
      metadata: { price: 3000 },
      company: { id: 'comp-1' },
      planPermissions: { getItems: () => [] },
    };
    subscriptions = [];
    stored = [];

    em = {
      findOne: jest.fn(async (entity: any, where: any) => {
        if (entity === User) return user;
        if (entity === Plan) return plan;
        if (entity === Subscription) {
          return subscriptions.find(s => matches(s, where)) ?? null;
        }
        return null;
      }),
      find: jest.fn(async (entity: any, where: any) => {
        if (entity === Subscription) {
          return subscriptions.filter(s => matches(s, where));
        }
        if (entity === SubscriptionPeriod) {
          return collectionOf(where.subscription).getItems();
        }
        return [];
      }),
      create: jest.fn((entity: any, data: any) =>
        entity === Subscription
          ? attach({ id: `sub-${subscriptions.length + 1}`, ...data })
          : { ...data }
      ),
      persist: jest.fn((item: any) => {
        (item instanceof Subscription ? subscriptions : stored).push(item);
      }),
      remove: jest.fn((item: any) => {
        stored = stored.filter(p => p !== item);
      }),
      flush: jest.fn(async () => {}),
      refresh: jest.fn(async () => {}),
      lock: jest.fn(async () => {}),
      transactional: jest.fn(async (work: any) => work(em)),
    };

    service = new SubscriptionService(em, {} as any);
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

  describe('before X', () => {
    it('leaves a scheduled period on the same subscription', async () => {
      const held = hold();

      const response = await assign('2026-03-20');

      expect(response).toMatchObject({ code: 200, success: true });
      expect(response.subscription).toBe(held);
      expect(subscriptions).toEqual([held]);
      expect(periodsOf(held)).toEqual([
        [START, X],
        [X, X_PLUS_MONTH],
      ]);
      expect(stored[1]).toMatchObject({
        origin: 'renewal',
        referencePrice: 3000,
      });
      expect(held.currentPeriodEnd).toEqual(X);
    });

    it('starts at the very instant the last one ends, compared by day', async () => {
      const end = new Date(2026, 2, 20, 11, 45);
      const held = hold({ currentPeriodEnd: end });

      await assign(new Date(2026, 2, 20));

      expect(periodsOf(held)[1]).toEqual([end, new Date(2026, 3, 20, 11, 45)]);
    });

    it('renews when X is later today and no date is given', async () => {
      const end = new Date(2026, 2, 10, 20);
      const held = hold({ currentPeriodEnd: end });

      await assign();

      expect(subscriptions).toHaveLength(1);
      expect(periodsOf(held)[1][0]).toEqual(end);
    });

    it.each([
      ['X again', X],
      ['a later date', new Date(2026, 2, 28)],
      ['the end of the scheduled one', X_PLUS_MONTH],
    ])('a second attempt at %s adds nothing', async (_name, date) => {
      const held = hold();
      await assign(X);

      await expect(assign(date)).rejects.toThrow(
        CONFLICT_ERRORS.PERIOD_ALREADY_SCHEDULED
      );
      expect(subscriptions).toEqual([held]);
      expect(periodsOf(held)).toHaveLength(2);
    });

    it('is refused while a Future Subscription to the plan is scheduled', async () => {
      const held = hold();
      hold({
        currentPeriodStart: new Date(2026, 2, 25),
        currentPeriodEnd: new Date(2026, 3, 25),
      });

      await expect(assign(X)).rejects.toThrow(
        CONFLICT_ERRORS.PERIOD_ALREADY_SCHEDULED
      );
      expect(periodsOf(held)).toHaveLength(1);
    });

    it('leaves the subscriptions to other plans alone', async () => {
      const other = hold({
        plan: { ...plan, id: 'plan-other' },
        cancelAtPeriodEnd: false,
      });
      const before = { ...other };
      hold();

      await assign(X);

      expect({ ...other }).toEqual(before);
      expect(periodsOf(other)).toHaveLength(1);
    });
  });

  describe('from an X already past', () => {
    it('reopens the lapsed subscription, ignoring endedAt', async () => {
      const held = holdLapsed();

      const response = await assign(PAST_X);

      expect(response.subscription).toBe(held);
      expect(subscriptions).toHaveLength(1);
      expect(held).toMatchObject({
        status: SubscriptionStatus.ACTIVE,
        currentPeriodStart: PAST_X,
        currentPeriodEnd: new Date(2026, 3, 5),
        cancelAtPeriodEnd: true,
      });
      expect(held.closingReason).toBeUndefined();
      expect(held.endedAt).toBeUndefined();
      expect(held.canceledAt).toBeUndefined();
      expect(periodsOf(held)).toHaveLength(2);
      expect(await hasAccess()).toBe(true);
    });

    it('renews one that is over but the cron has not closed yet', async () => {
      const held = holdLapsed({
        status: SubscriptionStatus.TRIALING,
        closingReason: undefined,
      });

      await assign(PAST_X);

      expect(subscriptions).toHaveLength(1);
      expect(held.status).toBe(SubscriptionStatus.ACTIVE);
      expect(held.currentPeriodStart).toEqual(PAST_X);
    });

    it('is refused when the resulting period is over too', async () => {
      const held = holdLapsed({
        currentPeriodStart: new Date(2026, 0, 5),
        currentPeriodEnd: new Date(2026, 1, 5),
      });

      await expect(assign(new Date(2026, 1, 5))).rejects.toThrow(
        BAD_REQUEST_ERRORS.BACKDATED_PERIOD_ALREADY_ELAPSED
      );
      expect(held.status).toBe(SubscriptionStatus.CANCELED);
    });

    it('is refused when it would run into a Future Subscription', async () => {
      const held = holdLapsed();
      hold({
        currentPeriodStart: new Date(2026, 3, 1),
        currentPeriodEnd: new Date(2026, 4, 1),
      });

      await expect(assign(PAST_X)).rejects.toThrow(
        CONFLICT_ERRORS.PERIOD_ALREADY_SCHEDULED
      );
      expect(held.status).toBe(SubscriptionStatus.CANCELED);
    });

    it('a repeated request does not renew twice', async () => {
      const held = holdLapsed();
      await assign(PAST_X);

      await expect(assign(PAST_X)).rejects.toThrow();
      expect(periodsOf(held)).toHaveLength(2);
    });
  });

  describe('any other start', () => {
    it.each([
      ['in the future', new Date(2026, 2, 25)],
      ['today', undefined],
      ['in the past', new Date(2026, 2, 7)],
    ])('after a past X, %s, is another subscription', async (_name, date) => {
      const held = holdLapsed();

      const response = await assign(date);

      expect(response.code).toBe(201);
      expect(subscriptions).toHaveLength(2);
      expect(held.status).toBe(SubscriptionStatus.CANCELED);
      expect(periodsOf(held)).toHaveLength(1);
    });

    it('after an X to come leaves the current one ending at X', async () => {
      const held = hold({ cancelAtPeriodEnd: false });

      const response = await assign(new Date(2026, 2, 21));

      expect(response.code).toBe(201);
      expect(subscriptions).toHaveLength(2);
      expect(held.currentPeriodEnd).toEqual(X);
      expect(held.cancelAtPeriodEnd).toBe(true);
    });

    it('before X while live is the same conflict as ever', async () => {
      hold();

      await expect(assign(new Date(2026, 2, 19))).rejects.toThrow(
        CONFLICT_ERRORS.USER_ALREADY_ACTIVE_IN_PLAN
      );
      await expect(assign()).rejects.toThrow(
        CONFLICT_ERRORS.USER_ALREADY_ACTIVE_IN_PLAN
      );
      await expect(assign(new Date(2026, 2, 1))).rejects.toThrow(
        CONFLICT_ERRORS.BACKDATED_OVERLAPS_EXISTING_ENTITLEMENT
      );
      expect(subscriptions).toHaveLength(1);
    });

    it.each([
      ['closed', {}],
      ['not closed yet', { status: SubscriptionStatus.ACTIVE }],
    ])('before X once lapsed (%s) is refused', async (_name, state) => {
      holdLapsed(state);

      await expect(assign(new Date(2026, 2, 4))).rejects.toThrow(
        CONFLICT_ERRORS.START_BEFORE_LAST_PERIOD_END
      );
      expect(subscriptions).toHaveLength(1);
    });

    it('looks at the last subscription to the plan, not at an older one', async () => {
      holdLapsed({
        currentPeriodStart: new Date(2026, 0, 1),
        currentPeriodEnd: new Date(2026, 1, 1),
      });
      const last = holdLapsed();

      const response = await assign(PAST_X);

      expect(response.subscription).toBe(last);
    });

    it('ignores an annulled Future Subscription', async () => {
      const held = holdLapsed();
      holdLapsed({
        closingReason: SubscriptionClosingReason.ANNULLED,
        currentPeriodStart: new Date(2026, 3, 1),
        currentPeriodEnd: new Date(2026, 2, 8),
      });

      const response = await assign(PAST_X);

      expect(response.subscription).toBe(held);
    });
  });

  it.each([
    ['the day it was cut', PAST_X],
    ['later', undefined],
  ])(
    'after a Radical Cancellation, %s, it is always another subscription',
    async (_name, date) => {
      const cut = holdLapsed({
        closingReason: SubscriptionClosingReason.RADICAL_CANCELLATION,
      });

      const response = await assign(date);

      expect(response.code).toBe(201);
      expect(response.subscription).not.toBe(cut);
      expect(cut.status).toBe(SubscriptionStatus.CANCELED);
    }
  );

  describe('a Session Pack is never renewed', () => {
    beforeEach(() => {
      plan.sessionCount = 10;
    });

    it('at X it is another subscription that starts where the pack ends', async () => {
      const end = new Date(2026, 2, 20, 11, 45);
      const pack = hold({ currentPeriodEnd: end });

      const { subscription } = await assign(X);

      expect(subscription).not.toBe(pack);
      expect(subscription.currentPeriodStart).toEqual(end);
      expect(subscription.creditsTotal).toBe(10);
      expect(periodsOf(pack)).toHaveLength(1);
    });

    it('at an X later today it still waits for the pack to end', async () => {
      const end = new Date(2026, 2, 10, 20);
      hold({ currentPeriodEnd: end });

      const { subscription } = await assign();

      expect(subscription.currentPeriodStart).toEqual(end);
    });

    it('at a past X it is another subscription too', async () => {
      const pack = holdLapsed();

      const { subscription } = await assign(PAST_X);

      expect(subscription).not.toBe(pack);
      expect(subscription.currentPeriodStart).toEqual(PAST_X);
      expect(pack.status).toBe(SubscriptionStatus.CANCELED);
    });
  });

  describe('the period change', () => {
    const JUST_BEFORE = new Date(X.getTime() - 1);
    const JUST_AFTER = new Date(X.getTime() + 1);
    const BEFORE_CRON = new Date(2026, 2, 20, 1, 59);

    it('keeps access whatever the hour of the cron', async () => {
      hold();
      await assign(X);

      for (const moment of [JUST_BEFORE, X, JUST_AFTER, BEFORE_CRON]) {
        at(moment);
        expect(await hasAccess()).toBe(true);
      }

      at(new Date(2026, 2, 20, 2));
      await service.processBillingCycle();
      expect(await hasAccess()).toBe(true);

      at(X_PLUS_MONTH);
      expect(await hasAccess()).toBe(false);
    });

    it('the cron moves the subscription on instead of closing it', async () => {
      const held = hold({ status: SubscriptionStatus.TRIALING });
      await assign(X);

      at(new Date(2026, 2, 20, 2));
      await service.processBillingCycle();

      expect(held).toMatchObject({
        status: SubscriptionStatus.ACTIVE,
        currentPeriodStart: X,
        currentPeriodEnd: X_PLUS_MONTH,
      });
      expect(held.closingReason).toBeUndefined();
    });

    it('the cron closes it once the renewed period is over as well', async () => {
      const held = hold();
      await assign(X);

      at(new Date(2026, 3, 21, 2));
      await service.processBillingCycle();

      expect(held).toMatchObject({
        status: SubscriptionStatus.CANCELED,
        closingReason: SubscriptionClosingReason.EXPIRED,
        currentPeriodEnd: X_PLUS_MONTH,
      });
    });

    it('the login payload reports the end of access, renewal included', async () => {
      hold();
      await assign(X);
      const permissions = new PermissionService(em);

      for (const moment of [NOW, BEFORE_CRON]) {
        at(moment);
        const context = await permissions.getLoginPermissionsContext(
          user,
          'comp-1'
        );
        expect(context.hasActiveSubscription).toBe(true);
        expect(context.endDate).toEqual(X_PLUS_MONTH);
        expect(context.subscriptions[0].endDate).toEqual(X_PLUS_MONTH);
      }
    });

    it('can be renewed again before the cron has moved it on', async () => {
      const held = hold();
      await assign(X);

      at(BEFORE_CRON);
      await assign(X_PLUS_MONTH);

      expect(periodsOf(held)).toEqual([
        [START, X],
        [X, X_PLUS_MONTH],
        [X_PLUS_MONTH, new Date(2026, 4, 20)],
      ]);
      expect(held.currentPeriodStart).toEqual(X);
    });

    it('a Radical Cancellation works before the cron has moved it on', async () => {
      const held = hold();
      await assign(X);

      at(BEFORE_CRON);
      await service.radicalCancelSubscription(
        { subscriptionId: held.id, reason: 'fraud' },
        'admin-1'
      );

      expect(periodsOf(held)).toEqual([
        [START, X],
        [X, BEFORE_CRON],
      ]);
      expect(await hasAccess()).toBe(false);
    });
  });

  describe('changing a subscription with a scheduled period', () => {
    it('a Radical Cancellation discards it', async () => {
      const held = hold();
      await assign(X);

      await service.radicalCancelSubscription(
        { subscriptionId: held.id, reason: 'fraud' },
        'admin-1'
      );

      expect(periodsOf(held)).toEqual([[START, NOW]]);
      at(new Date(2026, 2, 21));
      expect(await hasAccess()).toBe(false);
    });

    it('extending pushes it back, whole', async () => {
      const held = hold();
      await assign(X);

      await service.extendPeriod(held.id, 5, 'admin-1', 'gym closed');

      expect(periodsOf(held)).toEqual([
        [START, new Date(2026, 2, 25)],
        [new Date(2026, 2, 25), new Date(2026, 3, 25)],
      ]);
    });

    it('extending before the cron moves it on extends the period in progress', async () => {
      const held = hold();
      await assign(X);

      at(new Date(2026, 2, 20, 1));
      await service.extendPeriod(held.id, 5, 'admin-1', 'gym closed');

      expect(periodsOf(held)).toEqual([
        [START, X],
        [X, new Date(2026, 3, 25)],
      ]);
    });

    it('an override of the end drags it along', async () => {
      const held = hold();
      await assign(X);

      await service.adminOverride({
        subscriptionId: held.id,
        currentPeriodEnd: new Date(2026, 2, 15),
        reason: 'agreed',
        adminId: 'admin-1',
      });

      expect(periodsOf(held)).toEqual([
        [START, new Date(2026, 2, 15)],
        [new Date(2026, 2, 15), new Date(2026, 3, 15)],
      ]);
    });

    it('resuming a paused one leaves no overlap', async () => {
      const held = hold();
      await assign(X);
      await service.pauseSubscription(held.id);

      await service.resumeSubscription(held.id);

      const resumedEnd = new Date(2026, 3, 10, 15, 30);
      expect(periodsOf(held)).toEqual([
        [START, NOW],
        [NOW, resumedEnd],
        [resumedEnd, new Date(2026, 4, 10, 15, 30)],
      ]);
    });

    it('changing plan reprices it and keeps it contiguous', async () => {
      const held = hold();
      await assign(X);
      plan = {
        ...plan,
        id: 'plan-yearly',
        interval: PlanInterval.YEAR,
        metadata: { price: 30000 },
      };

      await service.changePlan({
        subscriptionId: held.id,
        newPlanId: 'plan-yearly',
      });

      expect(periodsOf(held)).toEqual([
        [START, new Date(2027, 1, 20)],
        [new Date(2027, 1, 20), new Date(2028, 1, 20)],
      ]);
      expect(stored[1].referencePrice).toBe(30000);
    });

    it('changing to a platform-charged plan drops the uncharged access', async () => {
      const held = hold();
      await assign(X);
      plan = { ...plan, id: 'plan-paid', amount: 5000 };

      await service.changePlan({
        subscriptionId: held.id,
        newPlanId: 'plan-paid',
      });

      expect(periodsOf(held)).toHaveLength(1);
    });
  });
});
