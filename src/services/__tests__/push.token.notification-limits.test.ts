import { EntityManager } from '@mikro-orm/core';

import { CurrentUser } from '../../types/common.type';
import { BadRequestError } from '../../utils/errors.util';
import { NotificationService } from '../notification.service';
import { NOTIFICATION_LIMITS, PushTokenService } from '../push.token.service';

jest.mock('../notification.service');

const sendToUsers = jest.fn(async () => 1);
(NotificationService as unknown as jest.Mock).mockImplementation(() => ({
  sendToUsers,
}));

const service = new PushTokenService({} as EntityManager);
const user = { id: 'admin', activeCompanyId: 'c1' } as CurrentUser;
const send = (title: string, body: string) =>
  service.sendNotification(user, title, body, false, ['u1']);

describe('PushTokenService.sendNotification — límites', () => {
  beforeEach(() => sendToUsers.mockClear());

  it('rechaza título o mensaje vacíos', async () => {
    await expect(send('  ', 'hola')).rejects.toBeInstanceOf(BadRequestError);
    await expect(send('hola', '')).rejects.toBeInstanceOf(BadRequestError);
    expect(sendToUsers).not.toHaveBeenCalled();
  });

  it('rechaza un mensaje por encima del límite', async () => {
    const body = 'a'.repeat(NOTIFICATION_LIMITS.body + 1);
    await expect(send('Aviso', body)).rejects.toThrow(/at most/);
    expect(sendToUsers).not.toHaveBeenCalled();
  });

  it('cuenta cada emoji como un carácter, también los compuestos', async () => {
    const body = '👨‍👩‍👧🇪🇸'.repeat(NOTIFICATION_LIMITS.body / 2);
    await expect(
      send('🔥'.repeat(NOTIFICATION_LIMITS.title), body)
    ).resolves.toMatchObject({ success: true });
    expect(sendToUsers).toHaveBeenCalledTimes(1);
  });

  it('envía el texto recortado y en la empresa activa', async () => {
    await send('  Hola  ', ' Mensaje 💪 ');
    expect(sendToUsers).toHaveBeenCalledWith(
      ['u1'],
      'Hola',
      'Mensaje 💪',
      expect.any(Object),
      'c1',
      { background: true }
    );
  });
});
