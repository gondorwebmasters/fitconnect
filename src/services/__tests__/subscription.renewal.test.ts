import moment from 'moment';

import { Plan, PlanInterval } from '../../entities/Plan';
import {
  Subscription,
  SubscriptionClosingReason,
  SubscriptionStatus,
} from '../../entities/Subscription';
import { SubscriptionPeriod } from '../../entities/SubscriptionPeriod';
import { User } from '../../entities/User';
import { subscriptionResolvers } from '../../graphql/resolvers/subscription.resolver';
import { matchesFilter } from '../../test-utils/matches-filter';
import {
  BAD_REQUEST_ERRORS,
  CONFLICT_ERRORS,
  ForbiddenError,
  UnauthorizedError,
} from '../../utils/errors.util';
import { CustomerService } from '../customer.service';
import { EntitlementService } from '../entitlement.service';
import { PermissionService } from '../permission.service';
import { SubscriptionService } from '../subscription.service';

const mockSendToUser = jest.fn();
jest.mock('../notification.service', () => ({
  NotificationService: jest.fn().mockImplementation(() => ({
    sendToUser: mockSendToUser,
  })),
}));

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

  /** Lo mismo, con el **Trim** confirmado por el administrador. */
  const assignTrimming = async (startDate?: Date | string): Promise<any> =>
    service.createSubscription({
      userId: 'user-1',
      planId: plan.id,
      companyId: 'comp-1',
      startDate,
      confirmTrim: true,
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
    mockSendToUser.mockReset().mockResolvedValue(undefined);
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
          return subscriptions.find(s => matchesFilter(s, where)) ?? null;
        }
        return null;
      }),
      find: jest.fn(async (entity: any, where: any) => {
        if (entity === Subscription) {
          return subscriptions.filter(s => matchesFilter(s, where));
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

    it('a repeated request does not renew twice', async () => {
      const held = holdLapsed();
      await assign(PAST_X);

      await expect(assign(PAST_X)).rejects.toThrow();
      expect(periodsOf(held)).toHaveLength(2);
    });
  });

  describe('a closed subscription whose X is still to come', () => {
    const holdClosedEarly = () => holdLapsed({ currentPeriodEnd: X });

    it('is reopened when renewed: a success always means access', async () => {
      const held = holdClosedEarly();

      const response = await assign(X);

      expect(response).toMatchObject({ code: 200, subscription: held });
      expect(held).toMatchObject({
        status: SubscriptionStatus.ACTIVE,
        currentPeriodEnd: X,
        nextBillingDate: X,
      });
      expect(held.closingReason).toBeUndefined();
      expect(held.endedAt).toBeUndefined();
      expect(periodsOf(held)[1]).toEqual([X, X_PLUS_MONTH]);
      expect(await hasAccess()).toBe(true);
      at(X);
      expect(await hasAccess()).toBe(true);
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

      for (const instant of [JUST_BEFORE, X, JUST_AFTER, BEFORE_CRON]) {
        at(instant);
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

      for (const instant of [NOW, BEFORE_CRON]) {
        at(instant);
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

  describe('when something is already scheduled', () => {
    const GAP = new Date(2026, 2, 28);
    const GAP_PLUS_MONTH = new Date(2026, 3, 28);

    /** Una Suscripción Futura al mismo plan, tras un hueco. */
    const holdFuture = (overrides: Record<string, any> = {}) =>
      hold({
        currentPeriodStart: new Date(2026, 2, 25),
        currentPeriodEnd: new Date(2026, 3, 25),
        ...overrides,
      });

    /** Deja el periodo en curso como un **Trim**: acaba en `end`, antes de X. */
    function trim(held: any, end: Date) {
      const period = stored.find(p => p.subscription === held);
      Object.assign(period, { originalEnd: period.periodEnd, periodEnd: end });
      Object.assign(held, { currentPeriodEnd: end, nextBillingDate: end });
    }

    /** Un Trim en una suscripción por tiempo: el siguiente periodo es suyo. */
    function holdTrimmed(end: Date) {
      const held = hold();
      trim(held, end);
      stored.push({
        subscription: held,
        periodStart: end,
        periodEnd: moment(end).add(1, 'month').toDate(),
        origin: 'renewal',
      });
      return held;
    }

    /** Un Trim en un bono: el siguiente es otra suscripción. */
    function holdTrimmedPack(end: Date) {
      plan.sessionCount = 10;
      const pack = hold();
      trim(pack, end);
      const next = holdFuture({
        currentPeriodStart: end,
        currentPeriodEnd: moment(end).add(1, 'month').toDate(),
      });
      return { pack, next };
    }

    const expectAnnulled = (subscription: any) => {
      expect(subscription).toMatchObject({
        status: SubscriptionStatus.CANCELED,
        closingReason: SubscriptionClosingReason.ANNULLED,
      });
      expect(periodsOf(subscription)).toEqual([]);
    };

    describe('another date replaces it', () => {
      it('the same date leaves a single scheduled period', async () => {
        const held = hold();
        await assign(X);

        const response = await assign(X);

        expect(response).toMatchObject({ code: 200, subscription: held });
        expect(periodsOf(held)).toEqual([
          [START, X],
          [X, X_PLUS_MONTH],
        ]);
      });

      it('a scheduled period by a Future Subscription', async () => {
        const held = hold();
        await assign(X);

        const { code, subscription } = await assign(GAP);

        expect(code).toBe(201);
        expect(periodsOf(held)).toEqual([[START, X]]);
        expect(held.cancelAtPeriodEnd).toBe(true);
        expect(periodsOf(subscription)).toEqual([[GAP, GAP_PLUS_MONTH]]);
      });

      it('measures against the current period, not the scheduled one', async () => {
        const held = hold();
        await assign(X);

        const { subscription } = await assign(X_PLUS_MONTH);

        expect(subscription).not.toBe(held);
        expect(periodsOf(held)).toEqual([[START, X]]);
      });

      it('a Future Subscription by a scheduled period', async () => {
        const held = hold();
        const future = holdFuture();

        const response = await assign(X);

        expect(response).toMatchObject({ code: 200, subscription: held });
        expect(periodsOf(held)[1]).toEqual([X, X_PLUS_MONTH]);
        expectAnnulled(future);
      });

      it('a Future Subscription by itself on another date', async () => {
        hold();
        const future = holdFuture();

        const response = await assign(GAP);

        expect(response).toMatchObject({ code: 200, subscription: future });
        expect(periodsOf(future)).toEqual([[GAP, GAP_PLUS_MONTH]]);
        expect(subscriptions).toHaveLength(2);
      });

      it('when X is later today', async () => {
        const end = new Date(2026, 2, 10, 20);
        const held = hold({ currentPeriodEnd: end });
        const future = holdFuture();

        await assign();

        expect(periodsOf(held)[1][0]).toEqual(end);
        expectAnnulled(future);
      });

      it('when X is already past and the renewal starts at once', async () => {
        const held = holdLapsed();
        const future = holdFuture();

        await assign(PAST_X);

        expect(held.status).toBe(SubscriptionStatus.ACTIVE);
        expect(held.currentPeriodStart).toEqual(PAST_X);
        expectAnnulled(future);
      });

      it('by a backdated subscription after a past X', async () => {
        const start = new Date(2026, 2, 7);
        holdLapsed();
        const future = holdFuture();

        const { code, subscription } = await assign(start);

        expect(code).toBe(201);
        expect(subscription.currentPeriodStart).toEqual(start);
        expectAnnulled(future);
      });

      it('also when the subscription that held it is paused', async () => {
        const held = hold();
        await assign(X);
        await service.pauseSubscription(held.id);

        const { subscription } = await assign(GAP);

        expect(subscription).not.toBe(held);
        expect(periodsOf(held)).toEqual([[START, X]]);
      });

      it('a pack that takes over later today is moved, not duplicated', async () => {
        const end = new Date(2026, 2, 10, 20);
        plan.sessionCount = 10;
        hold({ currentPeriodEnd: end });
        const { subscription: next } = await assign();

        const response = await assign(GAP);

        expect(response.subscription).toBe(next);
        expect(periodsOf(next)).toEqual([[GAP, GAP_PLUS_MONTH]]);
        expect(subscriptions).toHaveLength(2);
      });
    });

    describe('an invalid request leaves it as it was', () => {
      it.each([
        ['before X', new Date(2026, 2, 19)],
        ['today', undefined],
        ['in the past', new Date(2026, 2, 1)],
      ])('a start %s', async (_name, date) => {
        const held = hold();
        await assign(X);

        await expect(assign(date)).rejects.toThrow();

        expect(periodsOf(held)).toEqual([
          [START, X],
          [X, X_PLUS_MONTH],
        ]);
      });

      it('days already used by a lapsed subscription', async () => {
        holdLapsed();
        const future = holdFuture();

        await expect(assign(new Date(2026, 2, 4))).rejects.toThrow(
          CONFLICT_ERRORS.START_BEFORE_LAST_PERIOD_END
        );

        expect(future.status).toBe(SubscriptionStatus.ACTIVE);
        expect(periodsOf(future)).toHaveLength(1);
      });

      it('a payment method that does not exist', async () => {
        const held = hold({ cancelAtPeriodEnd: false });
        await assign(X);

        await expect(
          service.createSubscription({
            userId: 'user-1',
            planId: plan.id,
            companyId: 'comp-1',
            startDate: GAP,
            paymentMethodId: 'pm-unknown',
          })
        ).rejects.toThrow('Payment method not found');

        expect(periodsOf(held)).toHaveLength(2);
        expect(held.cancelAtPeriodEnd).toBe(false);
      });
    });

    describe('replacing after a Trim recovers the original end first', () => {
      const TRIMMED = new Date(2026, 2, 15);

      it('renewing at the original end', async () => {
        const held = holdTrimmed(TRIMMED);

        await assign(X);

        expect(periodsOf(held)).toEqual([
          [START, X],
          [X, X_PLUS_MONTH],
        ]);
        expect(stored[0].originalEnd).toBeUndefined();
        expect(held.currentPeriodEnd).toEqual(X);
      });

      it('leaving a gap after it', async () => {
        const held = holdTrimmed(TRIMMED);

        await assign(GAP);

        expect(periodsOf(held)).toEqual([[START, X]]);
        expect(held.currentPeriodEnd).toEqual(X);
      });

      it('a date between the trimmed end and the original one overlaps', async () => {
        const held = holdTrimmed(TRIMMED);

        await expect(assign(new Date(2026, 2, 17))).rejects.toThrow(
          CONFLICT_ERRORS.USER_ALREADY_ACTIVE_IN_PLAN
        );

        expect(held.currentPeriodEnd).toEqual(TRIMMED);
        expect(stored[0].originalEnd).toEqual(X);
      });

      it('a trimmed pack, whose next one is another subscription', async () => {
        const { pack, next } = holdTrimmedPack(TRIMMED);

        await assign(X);

        expect(periodsOf(pack)).toEqual([[START, X]]);
        expect(pack.currentPeriodEnd).toEqual(X);
        expect(periodsOf(next)).toEqual([[X, X_PLUS_MONTH]]);
      });
    });

    describe('annulling it', () => {
      const annul = (subscription: any): Promise<any> =>
        service.annulScheduledPeriod(subscription.id, 'admin-1');

      it('leaves the subscription ending with its current period', async () => {
        const held = hold();
        await assign(X);

        const response = await annul(held);

        expect(response).toMatchObject({ code: 200, subscription: held });
        expect(periodsOf(held)).toEqual([[START, X]]);
        expect(held.currentPeriodEnd).toEqual(X);
        expect(held.metadata.history.at(-1)).toMatchObject({
          event: 'scheduled_period_annulled',
          actor: 'admin-1',
        });

        at(new Date(2026, 2, 20, 2));
        await service.processBillingCycle();
        expect(held.closingReason).toBe(SubscriptionClosingReason.EXPIRED);
      });

      it('recovers the original end after a Trim', async () => {
        const held = holdTrimmed(new Date(2026, 2, 15));

        await annul(held);

        expect(periodsOf(held)).toEqual([[START, X]]);
        expect(held.currentPeriodEnd).toEqual(X);
      });

      it('can be scheduled again afterwards', async () => {
        const held = hold();
        await assign(X);
        await annul(held);

        await assign(X);

        expect(periodsOf(held)).toHaveLength(2);
      });

      it('is refused once it has started, even before the cron runs', async () => {
        const held = hold();
        await assign(X);

        at(X);
        await expect(annul(held)).rejects.toThrow(
          BAD_REQUEST_ERRORS.NO_SCHEDULED_PERIOD
        );
        expect(periodsOf(held)).toHaveLength(2);
      });

      it('is refused after renewing from a past X: that period has started', async () => {
        const held = holdLapsed();
        await assign(PAST_X);

        await expect(annul(held)).rejects.toThrow(
          BAD_REQUEST_ERRORS.NO_SCHEDULED_PERIOD
        );
        expect(periodsOf(held)).toHaveLength(2);
      });

      it('is refused when nothing is scheduled, keeping a trimmed pack as it is', async () => {
        const end = new Date(2026, 2, 15);
        const { pack } = holdTrimmedPack(end);

        await expect(annul(pack)).rejects.toThrow(
          BAD_REQUEST_ERRORS.NO_SCHEDULED_PERIOD
        );
        expect(pack.currentPeriodEnd).toEqual(end);
      });

      it('is refused for a subscription of another company', async () => {
        const held = hold();
        await assign(X);

        await expect(
          service.annulScheduledPeriod(held.id, 'admin-1', 'comp-2')
        ).rejects.toBeInstanceOf(ForbiddenError);
        expect(periodsOf(held)).toHaveLength(2);
      });

      it('takes the same permission as the Radical Cancellation', async () => {
        const held = hold();
        await assign(X);
        const annulAs = (permissionNames: string[]) =>
          (subscriptionResolvers.Mutation as any).annulScheduledPeriod(
            {},
            { subscriptionId: held.id },
            {
              em,
              paymentProcessor: {},
              currentUser: {
                id: 'admin-1',
                activeCompanyId: 'comp-1',
                permissionNames,
              },
            }
          );

        await expect(annulAs([])).rejects.toBeInstanceOf(ForbiddenError);
        expect(periodsOf(held)).toHaveLength(2);

        await annulAs(['plans:manage']);
        expect(periodsOf(held)).toHaveLength(1);
      });
    });

    describe('a deferred cancellation', () => {
      const cancelAs = (subscription: any, requester: Record<string, any>) =>
        service.cancelSubscription(
          { subscriptionId: subscription.id },
          'comp-1',
          requester as any
        );
      const ADMIN = { id: 'admin-1', isAdmin: true };
      const lastMessage = () => mockSendToUser.mock.calls.at(-1)?.[2];

      it('annuls it: the access ends with the current period', async () => {
        const held = hold();
        await assign(X);

        await cancelAs(held, ADMIN);

        expect(periodsOf(held)).toEqual([[START, X]]);
        expect(held.cancelAtPeriodEnd).toBe(true);
        expect(held.currentPeriodEnd).toEqual(X);
        expect(await hasAccess()).toBe(true);
        expect(lastMessage()).toContain('hasta el 20/03/2026');
        at(new Date(2026, 2, 21));
        expect(await hasAccess()).toBe(false);
      });

      it('gives a trimmed period its original end back', async () => {
        const held = holdTrimmed(new Date(2026, 2, 15));

        await cancelAs(held, ADMIN);

        expect(periodsOf(held)).toEqual([[START, X]]);
        expect(held.currentPeriodEnd).toEqual(X);
      });

      it('keeps whole a period that has already started', async () => {
        const held = hold();
        await assign(X);
        at(new Date(2026, 2, 21));

        await cancelAs(held, ADMIN);

        expect(periodsOf(held)).toHaveLength(2);
        expect(await hasAccess()).toBe(true);
      });

      it('leaves a trimmed pack and the one that follows it alone', async () => {
        const end = new Date(2026, 2, 15);
        const { pack, next } = holdTrimmedPack(end);

        await cancelAs(pack, ADMIN);

        expect(pack.currentPeriodEnd).toEqual(end);
        expect(next.status).toBe(SubscriptionStatus.ACTIVE);
      });
    });

    describe('annulling a Future Subscription', () => {
      const cancel = (subscription: any) =>
        service.radicalCancelSubscription(
          { subscriptionId: subscription.id, reason: 'mistake' },
          'admin-1'
        );

      it('gives the pack it trimmed its original end back', async () => {
        const { pack, next } = holdTrimmedPack(new Date(2026, 2, 15));

        await cancel(next);

        expectAnnulled(next);
        expect(periodsOf(pack)).toEqual([[START, X]]);
        expect(pack.currentPeriodEnd).toEqual(X);
      });

      it('counts as annulled too when it was to start later today', async () => {
        const { pack, next } = holdTrimmedPack(new Date(2026, 2, 10, 20));

        await cancel(next);

        expectAnnulled(next);
        expect(pack.currentPeriodEnd).toEqual(X);
      });

      it('cutting the pack in progress does not lengthen it', async () => {
        const { pack } = holdTrimmedPack(new Date(2026, 2, 15));

        await cancel(pack);

        expect(pack.currentPeriodEnd).toEqual(NOW);
      });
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

    it.each([
      ['closed', () => holdLapsed()],
      ['closed early', () => holdLapsed({ currentPeriodEnd: X })],
      [
        'over, but not closed by the cron yet',
        () => hold({ currentPeriodEnd: PAST_X }),
      ],
    ])('extending is refused when it is %s', async (_name, holdIt) => {
      const held = holdIt();
      const before = periodsOf(held);

      await expect(
        service.extendPeriod(held.id, 30, 'admin-1', 'gift')
      ).rejects.toThrow(BAD_REQUEST_ERRORS.SUBSCRIPTION_ALREADY_CLOSED);

      expect(periodsOf(held)).toEqual(before);
    });

    it('extending still works on a charged plan whose payment is pending', async () => {
      const held = hold({
        plan: { ...plan, id: 'plan-paid', amount: 5000 },
        status: SubscriptionStatus.PAST_DUE,
        currentPeriodEnd: PAST_X,
      });

      await service.extendPeriod(held.id, 10, 'admin-1', 'grace');

      expect(held.currentPeriodEnd).toEqual(new Date(2026, 2, 15));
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
        [START, resumedEnd],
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

  describe('who may grant access to an External Plan', () => {
    const LATER = new Date(2026, 2, 28);
    const MEMBER = {
      id: 'user-1',
      activeCompanyId: 'comp-1',
      permissionNames: ['schedules:read'],
      isSuperAdmin: false,
    };
    const ADMIN = {
      ...MEMBER,
      id: 'admin-1',
      permissionNames: ['plans:manage'],
    };

    const assignAs = (
      requester: Record<string, any>,
      input: Record<string, any> = {}
    ): Promise<any> =>
      (subscriptionResolvers.Mutation as any).createSubscription(
        {},
        { subscription: { userId: 'user-1', planId: plan.id, ...input } },
        { em, paymentProcessor: {}, currentUser: requester }
      );

    /** Los permisos que `requester` tiene en cada empresa. */
    const grantIn = (byCompany: Record<string, string[]>) =>
      jest
        .spyOn(PermissionService.prototype, 'getLoginPermissionNames')
        .mockImplementation(async (_user, company) => byCompany[company] ?? []);

    beforeEach(() => {
      // El resolver crea su propio servicio.
      jest
        .spyOn(CustomerService.prototype, 'getOrCreateCustomer')
        .mockResolvedValue({ id: 'cust-1' } as any);
    });

    it.each<[string, () => Promise<any> | any, Record<string, any>]>([
      ['renewing at X', () => hold(), { startDate: X }],
      ['renewing at a past X', () => holdLapsed(), { startDate: PAST_X }],
      [
        'replacing a scheduled period',
        async () => {
          hold();
          await assign(X);
        },
        { startDate: LATER },
      ],
      [
        'moving a Future Subscription',
        () => assign(LATER),
        { startDate: new Date(2026, 2, 29) },
      ],
      [
        'trimming',
        () => hold(),
        { startDate: new Date(2026, 2, 15), confirmTrim: true },
      ],
    ])('%s takes plans:manage', async (_name, given, input) => {
      await given();
      const before = JSON.stringify([
        subscriptions.map(s => [s.id, s.status, s.metadata, periodsOf(s)]),
      ]);

      await expect(assignAs(MEMBER, input)).rejects.toBeInstanceOf(
        ForbiddenError
      );
      expect(
        JSON.stringify([
          subscriptions.map(s => [s.id, s.status, s.metadata, periodsOf(s)]),
        ])
      ).toBe(before);

      expect(await assignAs(ADMIN, input)).toMatchObject({ success: true });
    });

    it('confirming a Trim takes it whatever the date', async () => {
      await expect(
        assignAs(MEMBER, { confirmTrim: true })
      ).rejects.toBeInstanceOf(ForbiddenError);
      expect(subscriptions).toEqual([]);
    });

    it.each<[string, () => any, Record<string, any>]>([
      ['a first signup', () => {}, {}],
      ['coming back after a gap', () => holdLapsed(), {}],
      [
        'one that starts after the live one',
        () => hold(),
        { startDate: LATER },
      ],
      [
        'the pack that follows the live one',
        () => {
          plan.sessionCount = 10;
          hold();
        },
        { startDate: X },
      ],
    ])('%s takes it too', async (_name, given, input) => {
      given();

      const before = subscriptions.length;

      await expect(assignAs(MEMBER, input)).rejects.toBeInstanceOf(
        ForbiddenError
      );
      expect(subscriptions).toHaveLength(before);

      expect(await assignAs(ADMIN, input)).toMatchObject({ code: 201 });
    });

    it('signing up to a global plan takes none', async () => {
      plan.company = undefined;

      expect(await assignAs(MEMBER)).toMatchObject({ code: 201 });
    });

    it.each([
      ['pausing', 'pauseSubscription', SubscriptionStatus.ACTIVE],
      ['resuming', 'resumeSubscription', SubscriptionStatus.PAUSED],
    ])('%s takes it', async (_name, mutation, status) => {
      const held = hold({ status });
      const end = held.currentPeriodEnd;
      const as = (requester: any) =>
        (subscriptionResolvers.Mutation as any)[mutation](
          {},
          { subscriptionId: held.id },
          { em, paymentProcessor: {}, currentUser: requester }
        );

      await expect(as(null)).rejects.toBeInstanceOf(UnauthorizedError);
      await expect(as(MEMBER)).rejects.toBeInstanceOf(ForbiddenError);
      expect(held.status).toBe(status);
      expect(held.currentPeriodEnd).toEqual(end);

      expect(await as(ADMIN)).toMatchObject({ success: true });
    });

    it('changing onto one takes it', async () => {
      const held = hold({ plan: { ...plan, id: 'plan-old', amount: 5000 } });
      const as = (requester: any) =>
        (subscriptionResolvers.Mutation as any).changePlan(
          {},
          { input: { subscriptionId: held.id, newPlanId: plan.id } },
          { em, paymentProcessor: {}, currentUser: requester }
        );

      await expect(as(null)).rejects.toBeInstanceOf(UnauthorizedError);
      await expect(as(MEMBER)).rejects.toBeInstanceOf(ForbiddenError);
      expect(held.plan.id).toBe('plan-old');

      expect(await as(ADMIN)).toMatchObject({ success: true });
    });

    it('a date that is not valid is the usual conflict for anyone', async () => {
      hold();

      await expect(
        assignAs(MEMBER, { startDate: new Date(2026, 2, 15) })
      ).rejects.toThrow(CONFLICT_ERRORS.USER_ALREADY_ACTIVE_IN_PLAN);
    });

    it('managing another company is not enough', async () => {
      hold();
      const asked = grantIn({ 'comp-2': ['plans:manage'] });

      await expect(
        assignAs({ ...ADMIN, activeCompanyId: 'comp-2' }, { startDate: X })
      ).rejects.toBeInstanceOf(ForbiddenError);
      expect(asked).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'admin-1' }),
        'comp-1'
      );
    });

    it('managing the company of the plan is, whichever is active', async () => {
      hold();
      grantIn({ 'comp-1': ['plans:manage'] });

      const response = await assignAs(
        { ...MEMBER, activeCompanyId: 'comp-2' },
        { startDate: X }
      );

      expect(response.code).toBe(200);
    });

    it('a super admin may anywhere', async () => {
      hold();

      const response = await assignAs(
        {
          ...MEMBER,
          activeCompanyId: 'comp-2',
          isSuperAdmin: true,
          permissionNames: ['*:*'],
        },
        { startDate: X }
      );

      expect(response.code).toBe(200);
    });

    it('a request without a session is refused', async () => {
      await expect(assignAs(null as any)).rejects.toBeInstanceOf(
        UnauthorizedError
      );
    });
  });

  describe('changing onto a plan that has a Future Subscription', () => {
    const FUTURE_START = new Date(2026, 2, 28);
    const live = () =>
      new EntitlementService(em).findLiveSubscriptions('user-1', 'comp-1');
    const changePlan = (subscription: any, prorate = false) =>
      service.changePlan({
        subscriptionId: subscription.id,
        newPlanId: plan.id,
        prorate,
      });
    let held: any;
    let future: any;

    /** Vigente en otro plan, mensual; `plan` es el de destino. */
    async function given(target: Record<string, any>) {
      held = hold({ plan: { ...plan, id: 'plan-old' } });
      plan = { ...plan, ...target };
      ({ subscription: future } = await assign(FUTURE_START));
    }

    it('pushes it back when the new period would reach it', async () => {
      await given({ interval: PlanInterval.MONTH, intervalCount: 3 });

      await changePlan(held);

      const end = new Date(2026, 4, 20);
      expect(periodsOf(held)).toEqual([[START, end]]);
      expect(periodsOf(future)).toEqual([[end, new Date(2026, 7, 20)]]);
      for (const instant of [FUTURE_START, new Date(2026, 3, 28)]) {
        at(instant);
        expect(await live()).toEqual([held]);
      }
      at(end);
      expect(await live()).toEqual([future]);
    });

    it('leaves it where it is when they do not meet', async () => {
      await given({});

      await changePlan(held);

      expect(held.currentPeriodEnd).toEqual(X);
      expect(future.currentPeriodStart).toEqual(FUTURE_START);
    });

    it('counts the scheduled period, which comes along to the new plan', async () => {
      const targetPlan = plan;
      plan = { ...plan, id: 'plan-old' };
      held = hold();
      await assign(X);
      plan = targetPlan;
      ({ subscription: future } = await assign(FUTURE_START));

      await changePlan(held);

      expect(periodsOf(held)).toEqual([
        [START, X],
        [X, X_PLUS_MONTH],
      ]);
      expect(future.currentPeriodStart).toEqual(X_PLUS_MONTH);
      at(FUTURE_START);
      expect(await live()).toEqual([held]);
    });

    it('does not move it when the charge of the change fails', async () => {
      await given({ intervalCount: 3 });
      plan.amount = 5000;
      jest
        .spyOn(SubscriptionService.prototype as any, 'applyPlanChangeProration')
        .mockRejectedValue(new Error('card declined'));

      await expect(changePlan(held, true)).rejects.toThrow('card declined');

      expect(future.currentPeriodStart).toEqual(FUTURE_START);
      expect(held.currentPeriodEnd).toEqual(X);
    });
  });

  describe('two operations at once', () => {
    /** Las filas que se bloquean, y si fue dentro de una transacción. */
    let locks: { plan: string; inTransaction: boolean }[];

    beforeEach(() => {
      locks = [];
      let inTransaction = false;
      em.transactional.mockImplementation(async (work: any) => {
        inTransaction = true;
        try {
          return await work(em);
        } finally {
          inTransaction = false;
        }
      });
      const find = em.find.getMockImplementation();
      em.find.mockImplementation(
        async (entity: any, where: any, options: any) => {
          if (options?.lockMode) {
            locks.push({ plan: where.plan?.id ?? 'any', inTransaction });
          }
          return find(entity, where);
        }
      );
    });

    const LOCKED = [{ plan: 'plan-monthly', inTransaction: true }];

    it.each<[string, (id: string) => Promise<any>]>([
      ['extending', id => service.extendPeriod(id, 5, 'admin-1', 'gift')],
      [
        'overriding the end',
        id =>
          service.adminOverride({
            subscriptionId: id,
            currentPeriodEnd: X_PLUS_MONTH,
            reason: 'agreed',
            adminId: 'admin-1',
          }),
      ],
      ['pausing', id => service.pauseSubscription(id)],
      ['undoing a cancellation', id => service.undoCancellation(id, 'admin-1')],
    ])('%s waits its turn like assigning does', async (_name, operate) => {
      const held = hold();

      await operate(held.id);

      expect(locks).toEqual(LOCKED);
    });

    it('resuming does too', async () => {
      const held = hold({ status: SubscriptionStatus.PAUSED });

      await service.resumeSubscription(held.id);

      expect(locks).toEqual(LOCKED);
    });

    it('changing plan locks everything the member has: the new plan may have nothing', async () => {
      const held = hold({ plan: { ...plan, id: 'plan-z' } });

      await service.changePlan({
        subscriptionId: held.id,
        newPlanId: 'plan-monthly',
      });

      expect(locks).toEqual([{ plan: 'any', inTransaction: true }]);
    });

    it('a change of plan that may charge stays out of a transaction', async () => {
      const held = hold({ plan: { ...plan, id: 'plan-z' } });
      plan.amount = 5000;

      await service.changePlan({
        subscriptionId: held.id,
        newPlanId: 'plan-monthly',
        prorate: true,
      });

      expect(em.transactional).not.toHaveBeenCalled();
      expect(held.plan).toBe(plan);
    });

    it.each([
      [
        'renewed',
        (held: any) => {
          held.currentPeriodStart = PAST_X;
          held.currentPeriodEnd = new Date(2026, 3, 5);
        },
        { status: SubscriptionStatus.ACTIVE },
      ],
      [
        'radically cancelled',
        (held: any) => {
          held.status = SubscriptionStatus.CANCELED;
          held.closingReason = SubscriptionClosingReason.RADICAL_CANCELLATION;
        },
        { closingReason: SubscriptionClosingReason.RADICAL_CANCELLATION },
      ],
    ])(
      'the cron does not close one %s while it was running',
      async (_name, change, expected) => {
        const held = hold({ currentPeriodEnd: PAST_X });
        const find = em.find.getMockImplementation();
        em.find.mockImplementation(
          async (entity: any, where: any, options: any) => {
            // Lo que otra petición dejó escrito, visto al conseguir el bloqueo.
            if (options?.lockMode) change(held);
            return find(entity, where, options);
          }
        );

        await service.processBillingCycle();

        expect(held).toMatchObject(expected);
      }
    );
  });

  describe('Trim: a confirmed start before X', () => {
    const TODAY = new Date(2026, 2, 10);
    const TODAY_PLUS_MONTH = new Date(2026, 3, 10);
    const D = new Date(2026, 2, 15);
    const D_PLUS_MONTH = new Date(2026, 3, 15);

    it('ends the current period there and schedules the next one', async () => {
      const held = hold();

      const response = await assignTrimming('2026-03-15');

      expect(response).toMatchObject({ code: 200, subscription: held });
      expect(subscriptions).toEqual([held]);
      expect(periodsOf(held)).toEqual([
        [START, D],
        [D, D_PLUS_MONTH],
      ]);
      expect(stored[0].originalEnd).toEqual(X);
      expect(held).toMatchObject({
        status: SubscriptionStatus.ACTIVE,
        currentPeriodEnd: D,
        nextBillingDate: D,
      });
    });

    it('keeps access before, at and after the trim date', async () => {
      const held = hold();
      await assignTrimming(D);

      for (const instant of [
        NOW,
        new Date(D.getTime() - 1),
        D,
        new Date(2026, 2, 15, 1, 59),
      ]) {
        at(instant);
        expect(await hasAccess()).toBe(true);
      }

      at(new Date(2026, 2, 15, 2));
      await service.processBillingCycle();
      expect(await hasAccess()).toBe(true);
      expect(held.currentPeriodEnd).toEqual(D_PLUS_MONTH);
    });

    it('today starts the next period at once', async () => {
      const held = hold({ status: SubscriptionStatus.TRIALING });

      await assignTrimming();

      expect(periodsOf(held)).toEqual([
        [START, TODAY],
        [TODAY, TODAY_PLUS_MONTH],
      ]);
      expect(held).toMatchObject({
        status: SubscriptionStatus.ACTIVE,
        currentPeriodStart: TODAY,
        currentPeriodEnd: TODAY_PLUS_MONTH,
      });
      expect(await hasAccess()).toBe(true);
      expect(
        await (subscriptionResolvers as any).Subscription.periodCount(
          held,
          {},
          { em }
        )
      ).toBe(2);
    });

    it.each([
      ['a time plan', undefined],
      ['a Session Pack', 10],
    ])(
      'that leaves the current period without days is refused: %s',
      async (_name, sessionCount) => {
        plan.sessionCount = sessionCount;
        const held = hold({
          currentPeriodStart: new Date(2026, 2, 10, 9),
          currentPeriodEnd: new Date(2026, 3, 10, 9),
        });

        await expect(assignTrimming()).rejects.toThrow(
          BAD_REQUEST_ERRORS.TRIM_LEAVES_NO_PERIOD
        );
        expect(periodsOf(held)).toHaveLength(1);
        expect(subscriptions).toHaveLength(1);
      }
    );

    it('repeating the one of today does not grant another period', async () => {
      const held = hold();
      await assignTrimming();

      await expect(assignTrimming()).rejects.toThrow(
        BAD_REQUEST_ERRORS.TRIM_LEAVES_NO_PERIOD
      );
      expect(periodsOf(held)).toHaveLength(2);
    });

    it('before today is the same conflict as without confirming', async () => {
      const held = hold();

      await expect(assignTrimming(new Date(2026, 2, 9))).rejects.toThrow(
        CONFLICT_ERRORS.BACKDATED_OVERLAPS_EXISTING_ENTITLEMENT
      );
      expect(periodsOf(held)).toEqual([[START, X]]);
    });

    it('without confirming, a trim already scheduled stays as it was', async () => {
      const held = hold();
      await assignTrimming(D);

      await expect(assign(new Date(2026, 2, 17))).rejects.toThrow(
        CONFLICT_ERRORS.USER_ALREADY_ACTIVE_IN_PLAN
      );
      expect(periodsOf(held)).toEqual([
        [START, D],
        [D, D_PLUS_MONTH],
      ]);
    });

    it('never trims a plan the platform charges', async () => {
      plan.amount = 5000;
      const held = hold();

      await expect(assignTrimming()).rejects.toThrow(
        CONFLICT_ERRORS.USER_ALREADY_ACTIVE_IN_PLAN
      );
      expect(periodsOf(held)).toEqual([[START, X]]);
    });

    it('the confirmation changes nothing when there is no overlap', async () => {
      const held = hold();

      await assignTrimming(X);

      expect(periodsOf(held)[0]).toEqual([START, X]);
      expect(stored[0].originalEnd).toBeUndefined();
    });

    it('another trim is measured from the original end', async () => {
      const later = new Date(2026, 2, 17);
      const held = hold();
      await assignTrimming(D);

      await assignTrimming(later);

      expect(periodsOf(held)).toEqual([
        [START, later],
        [later, new Date(2026, 3, 17)],
      ]);
      expect(stored[0].originalEnd).toEqual(X);
    });

    it('replaces a Future Subscription to the plan', async () => {
      const held = hold();
      const { subscription: future } = await assign(new Date(2026, 2, 28));

      await assignTrimming(D);

      expect(future.closingReason).toBe(SubscriptionClosingReason.ANNULLED);
      expect(periodsOf(held)).toHaveLength(2);
    });

    describe('of a Session Pack', () => {
      const live = () =>
        new EntitlementService(em).findLiveSubscriptions('user-1', 'comp-1');

      beforeEach(() => {
        plan.sessionCount = 10;
      });

      it('closes it at the new date and the next is another subscription', async () => {
        const pack = hold({ creditsUsed: 3 });

        const { code, subscription: next } = await assignTrimming(D);

        expect(code).toBe(201);
        expect(next).not.toBe(pack);
        expect(next).toMatchObject({ creditsTotal: 10, creditsUsed: 0 });
        expect(periodsOf(pack)).toEqual([[START, D]]);
        expect(periodsOf(next)).toEqual([[D, D_PLUS_MONTH]]);

        for (const [instant, expected] of [
          [new Date(D.getTime() - 1), pack],
          [D, next],
        ] as const) {
          at(instant);
          expect(await live()).toEqual([expected]);
        }

        at(new Date(2026, 2, 15, 2));
        await service.processBillingCycle();
        expect(pack).toMatchObject({
          status: SubscriptionStatus.CANCELED,
          closingReason: SubscriptionClosingReason.EXPIRED,
          currentPeriodEnd: D,
        });
        expect(await live()).toEqual([next]);
      });

      it('today closes it right away', async () => {
        const pack = hold();

        const { subscription: next } = await assignTrimming();

        expect(pack).toMatchObject({
          status: SubscriptionStatus.CANCELED,
          closingReason: SubscriptionClosingReason.EXPIRED,
          currentPeriodEnd: TODAY,
        });
        expect(pack.nextBillingDate).toBeUndefined();
        expect(periodsOf(next)).toEqual([[TODAY, TODAY_PLUS_MONTH]]);
        expect(await live()).toEqual([next]);
      });

      it('moves the one that was already going to follow it', async () => {
        const pack = hold();
        const { subscription: next } = await assign(X);

        for (const [date, end] of [
          [D, D_PLUS_MONTH],
          [TODAY, TODAY_PLUS_MONTH],
        ]) {
          const response = await assignTrimming(date);
          expect(response).toMatchObject({ code: 200, subscription: next });
          expect(periodsOf(pack)).toEqual([[START, date]]);
          expect(periodsOf(next)).toEqual([[date, end]]);
          expect(stored[0].originalEnd).toEqual(X);
        }
        expect(subscriptions).toHaveLength(2);
        expect(await live()).toEqual([next]);
      });

      it('recovers its end when the next one is annulled or moved to X', async () => {
        const pack = hold();
        const { subscription: next } = await assignTrimming(D);

        await assign(X);
        expect(periodsOf(pack)).toEqual([[START, X]]);

        await assignTrimming(D);
        await service.radicalCancelSubscription(
          { subscriptionId: next.id, reason: 'mistake' },
          'admin-1'
        );
        expect(periodsOf(pack)).toEqual([[START, X]]);
        expect(pack.currentPeriodEnd).toEqual(X);
      });
    });

    describe('tells the member', () => {
      const messages = () => mockSendToUser.mock.calls.map(call => call[2]);
      const annul = (subscription: any) =>
        service.annulScheduledPeriod(subscription.id, 'admin-1');
      const TRIMMED_TO_15 =
        'Tu periodo actual de "Cash membership" acaba el 15/03/2026 y el siguiente va del 15/03/2026 al 15/04/2026.';

      it.each([
        ['a time plan', undefined],
        ['a Session Pack', 10],
      ])('the new dates: %s', async (_name, sessionCount) => {
        plan.sessionCount = sessionCount;
        hold();

        const { subscription } = await assignTrimming(D);

        expect(mockSendToUser).toHaveBeenCalledWith(
          'user-1',
          expect.any(String),
          TRIMMED_TO_15,
          { type: 'info', subscriptionId: subscription.id },
          'comp-1'
        );
        expect(messages()).toHaveLength(1);
      });

      it('once the transaction is over, and a failed push undoes nothing', async () => {
        const held = hold();
        let committed = false;
        em.transactional.mockImplementation(async (work: any) => {
          const result = await work(em);
          committed = true;
          return result;
        });
        mockSendToUser.mockImplementation(async () => {
          expect(committed).toBe(true);
          throw new Error('push down');
        });
        jest.spyOn(console, 'error').mockImplementation(() => {});

        const response = await assignTrimming(D);

        expect(mockSendToUser).toHaveBeenCalledTimes(1);
        expect(response.success).toBe(true);
        expect(held.currentPeriodEnd).toEqual(D);
      });

      it('nothing when no day is lost', async () => {
        const held = hold();
        await assign(X);
        await assign(new Date(2026, 2, 28));
        await assign(X);
        await annul(held);

        expect(messages()).toEqual([]);
      });

      it('nothing new when the same trim is asked for again', async () => {
        hold();
        await assignTrimming(D);
        await assignTrimming(D);

        expect(messages()).toEqual([TRIMMED_TO_15]);
      });

      it.each([
        [
          'renewing at X',
          X,
          'acaba el 20/03/2026 y el siguiente va del 20/03/2026 al 20/04/2026.',
        ],
        [
          'leaving a gap',
          new Date(2026, 2, 28),
          'acaba el 20/03/2026 y el siguiente va del 28/03/2026 al 28/04/2026.',
        ],
      ])('again when it is replaced by %s', async (_name, date, text) => {
        hold();
        await assignTrimming(D);

        await assign(date);

        expect(messages()).toHaveLength(2);
        expect(messages()[1]).toContain(text);
      });

      it('again when it is annulled', async () => {
        const held = hold();
        await assignTrimming(D);

        await annul(held);

        expect(messages()[1]).toBe(
          'Tu periodo actual de "Cash membership" acaba el 20/03/2026. El siguiente periodo que tenías programado se ha anulado.'
        );
      });

      it('when the pack that was to follow is annulled, in one message', async () => {
        plan.sessionCount = 10;
        hold();
        const { subscription: next } = await assignTrimming(D);

        await service.radicalCancelSubscription(
          { subscriptionId: next.id, reason: 'mistake' },
          'admin-1'
        );

        expect(messages()).toHaveLength(2);
        expect(messages()[1]).toContain('se ha anulado');
        expect(messages()[1]).toContain(
          'Tu periodo actual vuelve a acabar el 20/03/2026.'
        );
      });
    });

    it('works on a resumed subscription, and so does undoing it', async () => {
      const held = hold();
      await service.pauseSubscription(held.id);
      await service.resumeSubscription(held.id);
      const resumedEnd = new Date(2026, 3, 10, 15, 30);
      expect(periodsOf(held)).toEqual([[START, resumedEnd]]);

      await assignTrimming(D);

      expect(held.currentPeriodStart).toEqual(NOW);
      expect(periodsOf(held)).toEqual([
        [START, D],
        [D, D_PLUS_MONTH],
      ]);

      await service.annulScheduledPeriod(held.id, 'admin-1');

      expect(held.currentPeriodEnd).toEqual(resumedEnd);
      expect(periodsOf(held)).toEqual([[START, resumedEnd]]);
    });

    describe('changing a trimmed period', () => {
      const annul = (subscription: any) =>
        service.annulScheduledPeriod(subscription.id, 'admin-1');
      const extend = (subscription: any) =>
        service.extendPeriod(subscription.id, 5, 'admin-1', 'gym closed');
      const day = (n: number, month = 2) => new Date(2026, month, n);

      it('extending it keeps the trim: the days are also added to the original end', async () => {
        const held = hold();
        await assignTrimming(D);

        await extend(held);
        expect(periodsOf(held)).toEqual([
          [START, day(20)],
          [day(20), day(20, 3)],
        ]);

        await annul(held);
        expect(periodsOf(held)).toEqual([[START, day(25)]]);
        expect(held.currentPeriodEnd).toEqual(day(25));
      });

      it('an end set by an administrator is the one kept', async () => {
        const held = hold();
        await assignTrimming(D);

        await service.adminOverride({
          subscriptionId: held.id,
          currentPeriodEnd: day(12),
          reason: 'agreed',
          adminId: 'admin-1',
        });
        await annul(held);

        expect(periodsOf(held)).toEqual([[START, day(12)]]);
        // Conocía el periodo que se ha anulado.
        expect(mockSendToUser).toHaveBeenCalledTimes(2);
      });

      it('changing plan recalculates it whole, and that end is the one kept', async () => {
        const held = hold();
        await assignTrimming(D);
        plan = {
          ...plan,
          id: 'plan-yearly',
          interval: PlanInterval.YEAR,
        };

        await service.changePlan({
          subscriptionId: held.id,
          newPlanId: 'plan-yearly',
        });
        await annul(held);

        expect(periodsOf(held)).toEqual([[START, new Date(2027, 1, 20)]]);
      });

      it('a Radical Cancellation is never undone by a later annulment', async () => {
        plan.sessionCount = 10;
        const pack = hold();
        const { subscription: next } = await assignTrimming(D);
        const cancel = (subscription: any) =>
          service.radicalCancelSubscription(
            { subscriptionId: subscription.id, reason: 'fraud' },
            'admin-1'
          );
        await cancel(pack);
        await service.adminOverride({
          subscriptionId: pack.id,
          status: SubscriptionStatus.ACTIVE,
          currentPeriodEnd: day(13),
          reason: 'mistake',
          adminId: 'admin-1',
        });

        await cancel(next);

        expect(periodsOf(pack)).toEqual([[START, day(13)]]);
      });

      it('extending a pack pushes back the one that follows', async () => {
        plan.sessionCount = 10;
        const pack = hold();
        const { subscription: next } = await assignTrimming(D);

        await extend(pack);

        expect(periodsOf(pack)).toEqual([[START, day(20)]]);
        expect(periodsOf(next)).toEqual([[day(20), day(20, 3)]]);
      });

      it('resuming a paused pack pushes back the one that follows', async () => {
        plan.sessionCount = 10;
        const pack = hold();
        const { subscription: next } = await assignTrimming(D);
        await service.pauseSubscription(pack.id);

        await service.resumeSubscription(pack.id);

        expect(next.currentPeriodStart).toEqual(pack.currentPeriodEnd);
      });

      it.each([
        ['extend', BAD_REQUEST_ERRORS.SUBSCRIPTION_ALREADY_CLOSED],
        ['resume', CONFLICT_ERRORS.USER_ALREADY_ACTIVE_IN_PLAN],
      ])(
        'a pack already relieved cannot come back: %s',
        async (action, error) => {
          plan.sessionCount = 10;
          const pack = hold();
          await assignTrimming(D);
          if (action === 'resume') await service.pauseSubscription(pack.id);
          at(new Date(2026, 2, 15, 1));

          await expect(
            action === 'resume'
              ? service.resumeSubscription(pack.id)
              : extend(pack)
          ).rejects.toThrow(error);
          expect(periodsOf(pack)).toEqual([[START, D]]);
        }
      );
    });
  });
});
