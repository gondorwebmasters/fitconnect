/** @jest-environment ./jest.environment.utc.js */
import { Plan, PlanInterval } from '../../entities/Plan';
import { Subscription, SubscriptionStatus } from '../../entities/Subscription';
import { SubscriptionPeriod } from '../../entities/SubscriptionPeriod';
import { User } from '../../entities/User';
import { matchesFilter } from '../../test-utils/matches-filter';
import { isFutureSubscription } from '../entitlement.service';
import { InvoiceService } from '../invoice.service';
import { SubscriptionPeriodService } from '../subscription-period.service';
import { SubscriptionService } from '../subscription.service';

/**
 * Las fechas de periodo son días de Madrid aunque el servidor esté en UTC. Las
 * esperadas son literales: las 00:00 de Madrid son las 23:00Z en invierno y las
 * 22:00Z en verano.
 */
describe('Period dates on a server running in UTC', () => {
  it('really runs in UTC', () => {
    expect(new Date(2026, 6, 1).toISOString()).toBe('2026-07-01T00:00:00.000Z');
  });

  describe('calculatePeriodEnd', () => {
    const { DAY, WEEK, MONTH, YEAR } = PlanInterval;

    it.each([
      // Entra o sale el horario de verano por el camino.
      ['1 Mar', '2026-02-28T23:00Z', MONTH, 1, '2026-03-31T22:00Z'],
      ['1 Oct', '2026-09-30T22:00Z', MONTH, 1, '2026-10-31T23:00Z'],
      ['28 Mar', '2026-03-27T23:00Z', DAY, 2, '2026-03-29T22:00Z'],
      ['20 Oct', '2026-10-19T22:00Z', WEEK, 1, '2026-10-26T23:00Z'],
      // El mismo día es otro mes en UTC.
      ['1 Feb', '2027-01-31T23:00Z', MONTH, 1, '2027-02-28T23:00Z'],
      ['1 Mar, trimestral', '2027-02-28T23:00Z', MONTH, 3, '2027-05-31T22:00Z'],
      // Un día que no existe en el mes de destino pasa al siguiente.
      ['31 Jan', '2026-01-30T23:00Z', MONTH, 1, '2026-03-02T23:00Z'],
      ['31 Mar', '2026-03-30T22:00Z', MONTH, 1, '2026-04-30T22:00Z'],
      ['29 Feb', '2028-02-28T23:00Z', YEAR, 1, '2029-02-28T23:00Z'],
      ['1 Jan', '2025-12-31T23:00Z', YEAR, 1, '2026-12-31T23:00Z'],
      // Conserva la hora de quien no empieza a medianoche.
      ['10 Mar, 11:45', '2026-03-10T10:45Z', MONTH, 1, '2026-04-10T09:45Z'],
      // Las 02:30 del 29 de marzo no existen.
      ['28 Mar, 02:30', '2026-03-28T01:30Z', DAY, 1, '2026-03-29T01:30Z'],
    ])('from %s', (_label, start, interval, intervalCount, end) => {
      const plan = { interval, intervalCount } as Plan;

      expect(
        new SubscriptionPeriodService({} as any).calculatePeriodEnd(
          new Date(start),
          plan
        )
      ).toEqual(new Date(end));
    });
  });

  it('an invoice covers the same dates as the period it pays', async () => {
    const em: any = {
      count: jest.fn(async () => 0),
      create: jest.fn((_entity: any, data: any) => ({ ...data })),
      persist: jest.fn(),
      persistAndFlush: jest.fn(async () => {}),
      flush: jest.fn(async () => {}),
      findOne: jest.fn(async () => ({ id: 'user-1' })),
      findOneOrFail: jest.fn(async () => ({ id: 'user-1' })),
    };
    const invoice = await new InvoiceService(em).createForSubscription({
      id: 'sub-1',
      user: { id: 'user-1' },
      company: { id: 'comp-1' },
      currentPeriodEnd: new Date('2026-02-28T23:00Z'),
      plan: {
        name: 'Premium',
        amount: 5000,
        currency: 'eur',
        interval: PlanInterval.MONTH,
        intervalCount: 1,
      },
    } as any);

    expect(invoice.periodEnd).toEqual(new Date('2026-03-31T22:00Z'));
  });

  it('a subscription is future from the midnight of the gym', () => {
    const now = new Date('2026-03-10T22:30Z'); // Las 23:30 del día 10.
    const startingOn = (start: string) =>
      ({ currentPeriodStart: new Date(start) }) as Subscription;

    expect(isFutureSubscription(startingOn('2026-03-10T23:00Z'), now)).toBe(
      true
    );
    expect(isFutureSubscription(startingOn('2026-03-10T22:45Z'), now)).toBe(
      false
    );
  });

  describe('assigning an External Plan', () => {
    const X = new Date('2026-02-28T23:00Z'); // 1 de marzo.
    let subscriptions: any[];
    let periods: any[];
    let service: SubscriptionService;

    const plan: any = {
      id: 'plan-1',
      name: 'Cash membership',
      amount: 0,
      currency: 'eur',
      interval: PlanInterval.MONTH,
      intervalCount: 1,
      isActive: true,
      company: { id: 'comp-1' },
    };
    const user: any = { id: 'user-1' };

    const assign = (startDate?: string): Promise<any> =>
      service.createSubscription({
        userId: 'user-1',
        planId: 'plan-1',
        companyId: 'comp-1',
        startDate,
      });

    beforeEach(() => {
      jest.useFakeTimers();
      jest.spyOn(console, 'log').mockImplementation(() => {});
      subscriptions = [];
      periods = [];
      const em: any = {
        findOne: jest.fn(async (entity: any) => {
          if (entity === User) return user;
          return entity === Plan ? plan : null;
        }),
        find: jest.fn(async (entity: any, where: any) => {
          if (entity === Subscription) {
            return subscriptions.filter(s => matchesFilter(s, where));
          }
          return entity === SubscriptionPeriod
            ? periods.filter(p => p.subscription === where.subscription)
            : [];
        }),
        create: jest.fn((entity: any, data: any) =>
          Object.assign(entity === Subscription ? new Subscription() : {}, data)
        ),
        persist: jest.fn((item: any) => {
          (item instanceof Subscription ? subscriptions : periods).push(item);
        }),
        flush: jest.fn(async () => {}),
        transactional: jest.fn(async (work: any) => work(em)),
      };
      service = new SubscriptionService(em, {} as any);
      jest
        .spyOn(SubscriptionService.prototype as any, 'getDefaultPaymentMethod')
        .mockResolvedValue(null);
      const customer = { id: 'cust-1' };
      jest
        .spyOn(
          (service as any).customerService.constructor.prototype,
          'getOrCreateCustomer'
        )
        .mockResolvedValue(customer);
    });

    afterEach(() => {
      jest.useRealTimers();
      jest.restoreAllMocks();
    });

    it('starts today at the midnight of the gym, not of the server', async () => {
      jest.setSystemTime(Date.parse('2026-02-28T23:30Z')); // 00:30 del 1 de marzo.

      const { subscription } = await assign();

      expect(subscription).toMatchObject({
        currentPeriodStart: X,
        currentPeriodEnd: new Date('2026-03-31T22:00Z'),
      });
    });

    it('renews at X, given as the day the member sees', async () => {
      jest.setSystemTime(Date.parse('2026-02-20T10:00Z'));
      const held = Object.assign(new Subscription(), {
        id: 'sub-1',
        status: SubscriptionStatus.ACTIVE,
        plan,
        user,
        company: plan.company,
        currentPeriodStart: new Date('2026-01-31T23:00Z'),
        currentPeriodEnd: X,
      });
      subscriptions.push(held);

      const { code, subscription } = await assign('2026-03-01');

      expect(code).toBe(200);
      expect(subscription).toBe(held);
      expect(periods).toMatchObject([
        { periodStart: X, periodEnd: new Date('2026-03-31T22:00Z') },
      ]);
    });
  });
});
