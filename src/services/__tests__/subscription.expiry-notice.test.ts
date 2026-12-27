import { Subscription, SubscriptionStatus } from '../../entities/Subscription';
import { matchesFilter } from '../../test-utils/matches-filter';
import { inBusinessZone } from '../../utils/business-time.util';
import { SubscriptionService } from '../subscription.service';

const mockSendToUser = jest.fn();
const mockSendEmail = jest.fn();

jest.mock('../notification.service', () => ({
  NotificationService: jest.fn().mockImplementation(() => ({
    sendToUser: mockSendToUser,
  })),
}));
jest.mock('../email.service', () => ({
  EmailService: jest.fn().mockImplementation(() => ({
    sendEmail: mockSendEmail,
  })),
}));

/**
 * El aviso de fin de suscripción sale el día antes del último día de acceso.
 * El EntityManager evalúa de verdad los filtros: el fallo que tenía era justo
 * que ninguna suscripción podía cumplirlos.
 */
describe('SubscriptionService — expiry notice', () => {
  const at = (text: string) => inBusinessZone(text).toDate();
  /** El cron, a las 10:00 UTC: mañana es el 27. */
  const NOW = new Date('2026-12-26T10:00:00Z');
  /** Sin acceso desde las 00:00 del 28: el último día es el 27. */
  const END = at('2026-12-28T00:00:00.000');

  const PLAN: any = {
    id: 'plan-1',
    name: 'Cuota mensual',
    amount: 0,
    company: { id: 'comp-1' },
  };

  let service: SubscriptionService;
  let held: any[];

  const periodsOf = (...periods: any[]) => ({
    isInitialized: () => true,
    getItems: () => periods,
  });

  const subscription = (overrides: Record<string, any> = {}) => ({
    id: 'sub-1',
    status: SubscriptionStatus.ACTIVE,
    user: { id: 'user-1', name: 'Ana <b>', email: 'member@example.com' },
    plan: PLAN,
    company: { id: 'comp-1', name: 'Mi gimnasio' },
    currentPeriodStart: at('2026-11-28T00:00:00.000'),
    currentPeriodEnd: END,
    cancelAtPeriodEnd: true,
    periods: periodsOf(),
    ...overrides,
  });

  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(NOW.getTime());
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    mockSendToUser.mockReset().mockResolvedValue(undefined);
    mockSendEmail.mockReset().mockResolvedValue(undefined);
    held = [subscription()];

    const em: any = {
      find: jest.fn(async (entity: any, where: any) =>
        entity === Subscription
          ? held.filter(item => matchesFilter(item, where))
          : []
      ),
    };
    service = new SubscriptionService(em, {} as any);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('tells the member their last day, by push and by email', async () => {
    expect(await service.notifyExpiringSubscriptions()).toBe(1);

    expect(mockSendToUser).toHaveBeenCalledWith(
      'user-1',
      expect.any(String),
      expect.stringContaining('27/12/2026'),
      expect.objectContaining({ subscriptionId: 'sub-1' }),
      'comp-1'
    );
    expect(mockSendToUser.mock.calls[0][2]).toContain('Cuota mensual');
    expect(mockSendEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'member@example.com',
        html: expect.stringContaining('27/12/2026'),
      })
    );
  });

  it('sends an email with every detail filled in', async () => {
    await service.notifyExpiringSubscriptions();

    const { html } = mockSendEmail.mock.calls[0][0];
    expect(html).toContain('Ana &lt;b&gt;');
    expect(html).toContain('Cuota mensual');
    expect(html).toContain('Mi gimnasio');
    expect(html).not.toMatch(/\[[A-Z][^\]]*\]|undefined/);
  });

  it.each([
    ['the last day is today', '2026-12-27T00:00:00.000', 0],
    ['it ends in the middle of tomorrow', '2026-12-27T18:30:00.000', 1],
    ['it ends at the very end of tomorrow', '2026-12-28T00:00:00.000', 1],
    ['it lasts into the day after', '2026-12-28T00:00:00.001', 0],
  ])('when %s, notifies accordingly', async (_case, end, expected) => {
    held = [subscription({ currentPeriodEnd: at(end) })];

    expect(await service.notifyExpiringSubscriptions()).toBe(expected);
  });

  it('includes a trial that ends', async () => {
    held = [subscription({ status: SubscriptionStatus.TRIALING })];

    expect(await service.notifyExpiringSubscriptions()).toBe(1);
  });

  it.each([SubscriptionStatus.CANCELED, SubscriptionStatus.PAUSED])(
    'leaves out a %s subscription',
    async status => {
      held = [subscription({ status })];

      expect(await service.notifyExpiringSubscriptions()).toBe(0);
    }
  );

  it('leaves out a platform-charged plan that renews by itself', async () => {
    held = [
      subscription({
        plan: { ...PLAN, amount: 5000 },
        cancelAtPeriodEnd: false,
      }),
    ];

    expect(await service.notifyExpiringSubscriptions()).toBe(0);
  });

  it('leaves out a global plan that does not close by itself', async () => {
    held = [
      subscription({
        plan: { ...PLAN, company: null },
        cancelAtPeriodEnd: false,
      }),
    ];

    expect(await service.notifyExpiringSubscriptions()).toBe(0);
  });

  it('leaves out who already has the next period scheduled', async () => {
    held = [
      subscription({
        periods: periodsOf({
          periodStart: END,
          periodEnd: at('2027-01-28T00:00:00.000'),
        }),
      }),
    ];

    expect(await service.notifyExpiringSubscriptions()).toBe(0);
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  describe('with another subscription waiting to start', () => {
    const future = (overrides: Record<string, any> = {}) =>
      subscription({
        id: 'sub-2',
        currentPeriodStart: END,
        currentPeriodEnd: at('2027-01-28T00:00:00.000'),
        ...overrides,
      });

    it('leaves out the member when it is to the same plan', async () => {
      held.push(future());

      expect(await service.notifyExpiringSubscriptions()).toBe(0);
    });

    it.each([
      ['to another plan', { plan: { ...PLAN, id: 'plan-2' } }],
      ['of another member', { user: { id: 'user-2' } }],
      ['already annulled', { status: SubscriptionStatus.CANCELED }],
    ])('still notifies when it is %s', async (_case, overrides) => {
      held.push(future(overrides));

      expect(await service.notifyExpiringSubscriptions()).toBe(1);
    });
  });

  it('keeps notifying the others when one delivery fails', async () => {
    held.push(subscription({ id: 'sub-2', user: { id: 'user-2' } }));
    mockSendToUser.mockRejectedValueOnce(new Error('push down'));

    await service.notifyExpiringSubscriptions();

    expect(mockSendToUser).toHaveBeenCalledTimes(2);
    expect(console.error).toHaveBeenCalled();
  });

  it('skips the email of a member without one', async () => {
    held = [subscription({ user: { id: 'user-1' } })];

    await service.notifyExpiringSubscriptions();

    expect(mockSendEmail).not.toHaveBeenCalled();
    expect(mockSendToUser).toHaveBeenCalledTimes(1);
  });
});
