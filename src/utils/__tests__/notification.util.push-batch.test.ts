import fetch from 'node-fetch';

import { sendPushNotifications } from '../notification.util';

jest.mock('node-fetch', () => jest.fn());
const mockedFetch = fetch as unknown as jest.Mock;

const okResponse = (tickets: any[]) => ({
  ok: true,
  status: 200,
  json: async () => ({ data: tickets }),
  text: async () => '',
});

describe('sendPushNotifications', () => {
  beforeEach(() => mockedFetch.mockReset());

  it('agrupa en lotes de 100 y elimina tokens duplicados', async () => {
    mockedFetch.mockImplementation(async (_url: string, init: any) => {
      const messages = JSON.parse(init.body);
      return okResponse(messages.map(() => ({ status: 'ok' })));
    });
    const tokens = Array.from(
      { length: 250 },
      (_, i) => `ExponentPushToken[${i}]`
    );

    const result = await sendPushNotifications(
      [...tokens, tokens[0]],
      't',
      'b'
    );

    expect(mockedFetch).toHaveBeenCalledTimes(3);
    const sizes = mockedFetch.mock.calls.map(c => JSON.parse(c[1].body).length);
    expect(sizes.sort((a, b) => b - a)).toEqual([100, 100, 50]);
    expect(result).toEqual({ sent: 250, failed: 0, invalidTokens: [] });
  });

  it('devuelve los tokens DeviceNotRegistered', async () => {
    mockedFetch.mockResolvedValue(
      okResponse([
        { status: 'ok' },
        {
          status: 'error',
          message: 'gone',
          details: { error: 'DeviceNotRegistered' },
        },
      ])
    );

    const result = await sendPushNotifications(['a', 'b'], 't', 'b');

    expect(result).toEqual({ sent: 1, failed: 1, invalidTokens: ['b'] });
  });

  it('no lanza si Expo falla: cuenta el lote como fallido', async () => {
    jest.useFakeTimers();
    mockedFetch.mockRejectedValue(new Error('ECONNRESET'));
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    const promise = sendPushNotifications(['a'], 't', 'b');
    await jest.runAllTimersAsync();
    const result = await promise;

    expect(mockedFetch).toHaveBeenCalledTimes(3);
    expect(result).toEqual({ sent: 0, failed: 1, invalidTokens: [] });
    errorSpy.mockRestore();
    jest.useRealTimers();
  });
});
