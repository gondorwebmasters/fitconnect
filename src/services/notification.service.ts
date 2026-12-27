import { EntityManager } from '@mikro-orm/core';

import { Notification } from '../entities/Notification';
import { PushToken } from '../entities/PushToken';
import { User } from '../entities/User';
import { PushNotificationData } from '../types/common.type';
import { NotificationType } from '../types/enums';
import {
  PushDataByToken,
  sendPushNotifications,
} from '../utils/notification.util';

import { BaseService } from './base.service';

export interface BulkSendOptions {
  /**
   * Si es true, el envío push no se espera: el método vuelve en cuanto las
   * notificaciones están guardadas y los push siguen en segundo plano. Para
   * envíos masivos lanzados desde una petición HTTP (evita timeouts).
   */
  background?: boolean;
}

/**
 * Notification Service - Handles in-app and push notifications
 */
export class NotificationService extends BaseService {
  private readonly isDev = process.env.NODE_ENV === 'development';
  private readonly testUserId = '0a7fcee9-64d1-4875-9a49-11c3778457df';
  private activeCompanyId: string | null | undefined;

  constructor(em: EntityManager) {
    super(em);
  }

  /**
   * Send notification to a specific user and save to database
   */
  public async sendToUser(
    userId: string,
    title: string,
    body: string,
    data?: PushNotificationData,
    companyId?: string | null
  ): Promise<void> {
    let targetUserId = userId;
    if (this.isDev) {
      targetUserId = this.testUserId;
    }

    const user = await this.em.findOne(
      User,
      { id: targetUserId },
      { populate: ['pushTokens'] }
    );

    if (!user) {
      if (this.isDev) {
        console.warn(
          `[NotificationService] Test user with ID '${targetUserId}' not found in development mode.`
        );
      }
      return;
    }

    let notificationType = NotificationType.INFO;
    if (data?.type) {
      const typeStr = String(data.type).toLowerCase();
      if (
        Object.values(NotificationType).includes(typeStr as NotificationType)
      ) {
        notificationType = typeStr as NotificationType;
      }
    }

    // Persist to database
    const notification = this.em.create(Notification, {
      user: user.id,
      type: notificationType,
      title,
      message: body,
      link: data?.link || null,
      company: companyId || null,
      read: false,
    });
    this.em.persist(notification);
    await this.em.flush();

    // Send push notification if user has tokens
    if (user.pushTokens && user.pushTokens.length > 0) {
      const tokens = user.pushTokens.getItems().map(t => t.token);
      const dataByToken: PushDataByToken = new Map(
        tokens.map(token => [token, { notificationId: notification.id }])
      );
      await this.sendToTokens(tokens, title, body, data, dataByToken);
    }
  }

  /**
   * Send notification to multiple users and save to database
   */
  public async sendToUsers(
    userIds: string[],
    title: string,
    body: string,
    data?: PushNotificationData,
    companyId?: string | null,
    options: BulkSendOptions = {}
  ): Promise<number> {
    let targetUserIds = userIds;
    if (this.isDev) {
      targetUserIds = [this.testUserId];
    }

    const users = await this.em.find(
      User,
      { id: { $in: targetUserIds } },
      { populate: ['pushTokens'] }
    );

    if (this.isDev && users.length === 0) {
      console.warn(
        `[NotificationService] Test user with ID '${this.testUserId}' not found in development mode.`
      );
      return 0;
    }

    let notificationType = NotificationType.INFO;
    if (data?.type) {
      const typeStr = String(data.type).toLowerCase();
      if (
        Object.values(NotificationType).includes(typeStr as NotificationType)
      ) {
        notificationType = typeStr as NotificationType;
      }
    }

    // Persist to database (one row per user: its id travels in that user's push)
    const notificationIdByUser = new Map<string, string>();
    for (const user of users) {
      const notification = this.em.create(Notification, {
        user: user.id,
        type: notificationType,
        title,
        message: body,
        link: data?.link || null,
        company: companyId || null,
        read: false,
      });
      this.em.persist(notification);
      notificationIdByUser.set(user.id, notification.id);
    }
    await this.em.flush();

    // Send push notifications
    await this.dispatchPush(
      users,
      title,
      body,
      data,
      options,
      notificationIdByUser
    );
    return users.length;
  }

  /**
   * Send notification to all active users and save to database
   */
  public async sendToAllActiveUsers(
    title: string,
    body: string,
    data?: PushNotificationData,
    excludeUserId?: string,
    companyId?: string | null,
    options: BulkSendOptions = {}
  ): Promise<number> {
    let users: User[];

    if (this.isDev) {
      const testUser = await this.em.findOne(
        User,
        { id: this.testUserId },
        { populate: ['pushTokens'] }
      );
      if (!testUser) {
        console.warn(
          `[NotificationService] Test user with ID '${this.testUserId}' not found in development mode.`
        );
        return 0;
      }
      users = [testUser];
    } else {
      const filter: any = {
        isBlocked: false,
        isActive: true,
      };

      if (excludeUserId) {
        filter.id = { $ne: excludeUserId };
      }

      users = await this.em.find(User, filter, {
        populate: ['pushTokens'],
      });
    }

    let notificationType = NotificationType.INFO;
    if (data?.type) {
      const typeStr = String(data.type).toLowerCase();
      if (
        Object.values(NotificationType).includes(typeStr as NotificationType)
      ) {
        notificationType = typeStr as NotificationType;
      }
    }

    // Persist to database (one row per user: its id travels in that user's push)
    const notificationIdByUser = new Map<string, string>();
    for (const user of users) {
      const notification = this.em.create(Notification, {
        user: user.id,
        type: notificationType,
        title,
        message: body,
        link: data?.link || null,
        company: companyId || null,
        read: false,
      });
      this.em.persist(notification);
      notificationIdByUser.set(user.id, notification.id);
    }
    await this.em.flush();

    // Send push notifications
    await this.dispatchPush(
      users,
      title,
      body,
      data,
      options,
      notificationIdByUser
    );
    return users.length;
  }

  /**
   * Get paginated notifications for a user
   */
  public async getUserNotifications(
    userId: string,
    limit: number = 20,
    page: number = 1
  ): Promise<{ notifications: Notification[]; hasMore: boolean }> {
    const offset = (page - 1) * limit;

    const user = await this.em.findOne(
      User,
      { id: userId },
      { filters: false }
    );

    this.activeCompanyId = user?.activeCompanyId;

    let notifications: Notification[] = [];
    if (this.activeCompanyId)
      notifications = await this.em.find(
        Notification,
        { user: userId },
        {
          limit: limit + 1,
          offset,
          orderBy: { created_at: 'DESC' },
          populate: ['company', 'user'],
        }
      );

    const hasMore = notifications.length > limit;
    if (hasMore) {
      notifications.pop();
    }

    return {
      notifications,
      hasMore,
    };
  }

  /**
   * Mark a notification as read
   */
  /**
   * Returns one notification of the user (ownership enforced by the filter), with its company.
   */
  public async getUserNotification(
    notificationId: string,
    userId: string
  ): Promise<Notification> {
    const notification = await this.em.findOne(
      Notification,
      { id: notificationId, user: userId },
      { populate: ['company', 'user'] }
    );

    if (!notification) {
      throw new Error('Notification not found');
    }

    return notification;
  }

  public async markAsRead(
    notificationId: string,
    userId: string
  ): Promise<Notification> {
    const notification = await this.em.findOne(
      Notification,
      { id: notificationId, user: userId },
      { populate: ['company', 'user'] }
    );

    if (!notification) {
      throw new Error('Notification not found');
    }

    notification.read = true;
    await this.em.flush();

    return notification;
  }

  /**
   * Mark all notifications of a user as read
   */
  public async markAllAsRead(userId: string): Promise<void> {
    const notifications = await this.em.find(Notification, {
      user: userId,
      read: false,
    });

    for (const notification of notifications) {
      notification.read = true;
    }

    await this.em.flush();
  }

  /**
   * Clean old notifications (older than X days)
   */
  public async cleanOldNotifications(days: number = 30): Promise<void> {
    const cutOffDate = new Date();
    cutOffDate.setDate(cutOffDate.getDate() - days);

    await this.em.nativeDelete(Notification, {
      created_at: { $lt: cutOffDate },
    });
  }

  /**
   * Helper: envía los push a los usuarios, esperando o en segundo plano.
   * Los tokens se extraen antes para no tocar el EntityManager de la
   * petición una vez respondida.
   */
  private async dispatchPush(
    users: User[],
    title: string,
    body: string,
    data: PushNotificationData | undefined,
    options: BulkSendOptions,
    notificationIdByUser?: Map<string, string>
  ): Promise<void> {
    const tokens: string[] = [];
    const dataByToken: PushDataByToken = new Map();
    for (const user of users) {
      if (!user.pushTokens?.isInitialized()) continue;
      const notificationId = notificationIdByUser?.get(user.id);
      for (const { token } of user.pushTokens.getItems()) {
        tokens.push(token);
        if (notificationId) dataByToken.set(token, { notificationId });
      }
    }
    const sending = this.sendToTokens(tokens, title, body, data, dataByToken);

    if (options.background) {
      sending.catch(error =>
        console.error('[NotificationService] Background push failed:', error)
      );
      return;
    }
    await sending;
  }

  /**
   * Helper: envía a los tokens por lotes y borra los que Expo da por
   * desregistrados (app desinstalada, token caducado).
   */
  private async sendToTokens(
    tokens: string[],
    title: string,
    body: string,
    data?: PushNotificationData,
    dataByToken?: PushDataByToken
  ): Promise<void> {
    if (tokens.length === 0) return;

    const result = await sendPushNotifications(
      tokens,
      title,
      body,
      data,
      dataByToken
    );
    if (result.failed > 0) {
      console.warn(
        `[NotificationService] Push: ${result.sent} enviados, ${result.failed} fallidos (${result.invalidTokens.length} tokens inválidos)`
      );
    }

    if (result.invalidTokens.length > 0) {
      try {
        await this.em
          .fork()
          .nativeDelete(PushToken, { token: { $in: result.invalidTokens } });
      } catch (error) {
        console.error(
          '[NotificationService] Could not remove invalid push tokens:',
          error
        );
      }
    }
  }
}
