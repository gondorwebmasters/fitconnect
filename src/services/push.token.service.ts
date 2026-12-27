import { EntityManager } from '@mikro-orm/core';

import { PushToken } from '../entities/PushToken';
import { User } from '../entities/User';
import {
  CurrentUser,
  PushNotificationData,
  ServiceResponse,
} from '../types/common.type';
import { NotificationType } from '../types/enums';
import {
  BadRequestError,
  createServiceResponse,
  InternalServerError,
  NotFoundError,
  UnauthorizedError,
} from '../utils/errors.util';

import { BaseService } from './base.service';
import { NotificationService } from './notification.service';

/**
 * Límites de una notificación. El título va a `varchar(255)` y el mensaje a
 * `text`; estos topes son los de producto (el aviso del móvil recorta mucho
 * antes) y dejan margen bajo los 4 KB de payload de Expo.
 * Se cuentan caracteres visibles, no unidades UTF-16: un emoji cuenta 1.
 */
export const NOTIFICATION_LIMITS = { title: 80, body: 1000 } as const;

const visibleLength = (text: string): number =>
  [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text)]
    .length;

export class PushTokenService extends BaseService {
  constructor(em: EntityManager) {
    super(em);
  }

  /**
   * Registrar push token para notificaciones
   */
  public async registerToken(
    currentUser: CurrentUser,
    token: string
  ): Promise<ServiceResponse> {
    if (!currentUser) {
      throw new UnauthorizedError();
    }

    try {
      // Verificar si ya existe el token
      const existing = await this.em.findOne(
        PushToken,
        { token },
        {
          filters: {
            companyContext: false,
          },
        }
      );

      if (existing) {
        if (existing.user.id !== currentUser.id) {
          existing.user = this.em.getReference(User, currentUser.id);
        }
        await this.em.flush();
      } else {
        const newToken = this.em.create(PushToken, {
          token,
          user: currentUser.id,
        });
        this.em.persist(newToken);
        await this.em.flush();
      }

      return createServiceResponse(201, 'The token has been registered', true);
    } catch (e: any) {
      throw new InternalServerError(`Error registering token ${e.message}`);
    }
  }

  /**
   * Enviar notificación push a usuarios y guardarla en la base de datos
   */
  public async sendNotification(
    currentUser: CurrentUser,
    title: string,
    body: string,
    forAll: boolean = false,
    userIds?: string[],
    type?: NotificationType,
    categoryIdentifier?: string
  ): Promise<ServiceResponse> {
    if (!currentUser) {
      throw new UnauthorizedError();
    }

    title = title?.trim() ?? '';
    body = body?.trim() ?? '';
    if (!title || !body) {
      throw new BadRequestError('Title and message are required');
    }
    if (visibleLength(title) > NOTIFICATION_LIMITS.title) {
      throw new BadRequestError(
        `Title must be at most ${NOTIFICATION_LIMITS.title} characters`
      );
    }
    if (visibleLength(body) > NOTIFICATION_LIMITS.body) {
      throw new BadRequestError(
        `Message must be at most ${NOTIFICATION_LIMITS.body} characters`
      );
    }

    const notificationService = new NotificationService(this.em);
    const data: PushNotificationData = {
      type: type || NotificationType.INFO,
      ...(categoryIdentifier ? { categoryIdentifier } : {}),
    };

    const companyId = currentUser.activeCompanyId ?? null;
    // Envíos masivos: se responde en cuanto las notificaciones están
    // guardadas y los push salen en segundo plano. Esperar a Expo dentro de
    // la petición hacía que el backoffice cortara por timeout.
    const options = { background: true };

    if (userIds && userIds.length > 0) {
      const uniqueIds = [...new Set(userIds)];
      const delivered = await notificationService.sendToUsers(
        uniqueIds,
        title,
        body,
        data,
        companyId,
        options
      );
      const skipped = uniqueIds.length - delivered;
      return createServiceResponse(
        201,
        skipped > 0
          ? `The message has been sent to ${delivered} users (${skipped} not found in this company)`
          : `The message has been sent to ${delivered} users`,
        true
      );
    }

    if (forAll) {
      const delivered = await notificationService.sendToAllActiveUsers(
        title,
        body,
        data,
        undefined,
        companyId,
        options
      );
      return createServiceResponse(
        201,
        `The message has been sent to ${delivered} users`,
        true
      );
    }

    await notificationService.sendToUser(currentUser.id, title, body, data);
    return createServiceResponse(201, 'The message has been sent', true);
  }

  /**
   * Remover push token
   */
  public async removePushToken(
    currentUser: CurrentUser,
    token: string
  ): Promise<ServiceResponse> {
    if (!currentUser) {
      throw new UnauthorizedError();
    }
    const pushTokenRepo = this.em.getRepository(PushToken);
    const pushToken = await pushTokenRepo.findOne({
      token,
      user: currentUser.id,
    });

    if (!pushToken) {
      throw new NotFoundError('Push token not found for the current user');
    }

    this.em.remove(pushToken);
    await this.em.flush();

    return createServiceResponse(200, 'Push token removed successfully', true);
  }
}
