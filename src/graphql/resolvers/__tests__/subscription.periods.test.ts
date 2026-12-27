import { makeExecutableSchema } from '@graphql-tools/schema';
import { graphql } from 'graphql';

import { typeDefs } from '../../schema/schema';
import resolvers from '../index';

/** `Subscription.periods` y `Subscription.periodCount` tal como los ve un front. */
describe('Subscription.periods and periodCount', () => {
  const period = (id: string, start: string, end: string, extra = {}) => ({
    id,
    periodStart: new Date(start),
    periodEnd: new Date(end),
    origin: 'renewal',
    ...extra,
  });

  async function query(items: any[], dates: Record<string, any> = {}) {
    const subscription = {
      id: 'sub-1',
      failedPaymentAttempts: 0,
      status: 'active',
      isActive: true,
      ...dates,
      periods: { load: async () => ({ getItems: () => items }) },
    };
    const schema = makeExecutableSchema({
      typeDefs,
      resolvers: {
        ...resolvers,
        Query: { getSubscription: () => ({ subscription }) },
      } as any,
    });
    const result: any = await graphql({
      schema,
      source: `{
        getSubscription(subscriptionId: "sub-1") {
          subscription {
            periodCount
            currentPeriodStart
            currentPeriodEnd
            daysUntilRenewal
            scheduledPeriod { id periodEnd }
            periods { id origin referencePrice invoiceId }
          }
        }
      }`,
      contextValue: { em: {} },
    });
    return result.data.getSubscription.subscription;
  }

  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    jest.setSystemTime(new Date('2026-03-10T12:00:00Z').getTime());
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('counts only the periods already started and lists them all', async () => {
    const subscription = await query([
      period('p-1', '2026-02-01', '2026-03-01', {
        origin: 'signup',
        referencePrice: 3000,
      }),
      period('p-2', '2026-03-01', '2026-04-01', { invoice: { id: 'inv-1' } }),
      period('p-3', '2026-04-01', '2026-05-01'),
    ]);

    expect(subscription.periodCount).toBe(2);
    expect(subscription.periods).toEqual([
      { id: 'p-1', origin: 'signup', referencePrice: 3000, invoiceId: null },
      {
        id: 'p-2',
        origin: 'renewal',
        referencePrice: null,
        invoiceId: 'inv-1',
      },
      { id: 'p-3', origin: 'renewal', referencePrice: null, invoiceId: null },
    ]);
  });

  it('is zero when nothing has started', async () => {
    const subscription = await query([
      period('p-1', '2026-04-01', '2026-05-01'),
    ]);

    expect(subscription.periodCount).toBe(0);
  });

  describe('with a renewed period', () => {
    const FEB = new Date('2026-02-01');
    const items = (change: string) => [
      period('p-1', '2026-02-01', change),
      period('p-2', change, '2026-04-20'),
    ];

    it('exposes it apart while it is scheduled', async () => {
      const change = '2026-03-20';
      const subscription = await query(items(change), {
        currentPeriodStart: FEB,
        currentPeriodEnd: new Date(change),
      });

      expect(subscription.scheduledPeriod).toEqual({
        id: 'p-2',
        periodEnd: new Date('2026-04-20'),
      });
      expect(subscription.currentPeriodEnd).toEqual(new Date(change));
      expect(subscription.daysUntilRenewal).toBe(10);
    });

    it('reports it as current once started, before the cron moves it on', async () => {
      const change = '2026-03-10';
      const subscription = await query(items(change), {
        currentPeriodStart: FEB,
        currentPeriodEnd: new Date(change),
      });

      expect(subscription).toMatchObject({
        scheduledPeriod: null,
        periodCount: 2,
        currentPeriodStart: new Date(change),
        currentPeriodEnd: new Date('2026-04-20'),
        daysUntilRenewal: 41,
      });
    });

    it('is null in a Future Subscription, whose own dates say so', async () => {
      const subscription = await query(
        [period('p-1', '2026-04-01', '2026-05-01')],
        {
          currentPeriodStart: new Date('2026-04-01'),
          currentPeriodEnd: new Date('2026-05-01'),
        }
      );

      expect(subscription.scheduledPeriod).toBeNull();
    });
  });
});
