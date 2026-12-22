import fetch from 'node-fetch';

import { PushNotificationData } from '../types/common.type';

/**
 * Fábrica del mensaje de Expo Push API. La categoría y los adjuntos son
 * siempre opcionales: si no vienen en `data`, el mensaje resultante es
 * idéntico al formato histórico (sin categoryId/richContent/mutableContent),
 * preservando el comportamiento de las notificaciones genéricas existentes.
 */
export function buildExpoPushMessage(
  token: string,
  title: string,
  body: string,
  data?: PushNotificationData
) {
  const { categoryIdentifier, richContent, ...restData } = data ?? {};

  const message: Record<string, any> = {
    to: token,
    sound: 'default',
    title,
    body,
    data: data ? restData : undefined,
    content_available: true,
    priority: 'high',
    badge: 1,
  };

  if (categoryIdentifier) {
    message.categoryId = categoryIdentifier;
  }

  if (richContent?.image) {
    message.richContent = { image: richContent.image };
    message.mutableContent = true;
  }

  return message;
}

const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send';
/** Máximo de mensajes que Expo acepta en una sola petición. */
export const EXPO_BATCH_SIZE = 100;
/** Peticiones simultáneas a Expo (Expo limita a ~600 notificaciones/s). */
const EXPO_CONCURRENCY = 4;
const EXPO_MAX_RETRIES = 2;

const EXPO_HEADERS = {
  Accept: 'application/json',
  'Accept-encoding': 'gzip, deflate',
  'Content-Type': 'application/json',
};

export async function sendPushNotification(
  token: string,
  title: string,
  body: string,
  data?: PushNotificationData
) {
  const message = buildExpoPushMessage(token, title, body, data);

  const response = await fetch(EXPO_PUSH_URL, {
    method: 'POST',
    headers: EXPO_HEADERS,
    body: JSON.stringify(message),
  });

  return response.json();
}

export interface PushBatchResult {
  sent: number;
  failed: number;
  /** Tokens que Expo marca como `DeviceNotRegistered`: hay que borrarlos. */
  invalidTokens: string[];
}

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Envía un lote (≤100) a Expo; reintenta ante 429/5xx. */
async function postBatch(
  messages: Record<string, any>[]
): Promise<PushBatchResult> {
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch(EXPO_PUSH_URL, {
        method: 'POST',
        headers: EXPO_HEADERS,
        body: JSON.stringify(messages),
      });

      const retryable = response.status === 429 || response.status >= 500;
      if (retryable && attempt < EXPO_MAX_RETRIES) {
        await wait(1000 * 2 ** attempt);
        continue;
      }
      if (!response.ok) {
        const text = await response.text();
        console.error(
          `[push] Expo respondió ${response.status} a un lote de ${messages.length}: ${text.slice(0, 300)}`
        );
        return { sent: 0, failed: messages.length, invalidTokens: [] };
      }

      const json: any = await response.json();
      const tickets: any[] = Array.isArray(json?.data) ? json.data : [];
      const result: PushBatchResult = { sent: 0, failed: 0, invalidTokens: [] };

      messages.forEach((message, i) => {
        const ticket = tickets[i];
        if (ticket?.status === 'ok') {
          result.sent++;
          return;
        }
        result.failed++;
        if (ticket?.details?.error === 'DeviceNotRegistered') {
          result.invalidTokens.push(message.to);
        } else {
          console.error(
            `[push] Falló el envío a ${message.to}: ${ticket?.message ?? 'sin ticket'}`
          );
        }
      });
      return result;
    } catch (error: any) {
      if (attempt < EXPO_MAX_RETRIES) {
        await wait(1000 * 2 ** attempt);
        continue;
      }
      console.error(`[push] Error de red con Expo: ${error?.message}`);
      return { sent: 0, failed: messages.length, invalidTokens: [] };
    }
  }
}

/** Datos que varían por destinatario (p. ej. el id de SU notificación guardada). */
export type PushDataByToken = Map<string, Record<string, unknown>>;

/**
 * Envía el mismo mensaje a muchos tokens usando la API por lotes de Expo
 * (100 mensajes por petición, varias peticiones en paralelo). Nunca lanza:
 * devuelve el recuento y los tokens que ya no son válidos.
 * `dataByToken` añade a `data` los campos propios de cada token.
 */
export async function sendPushNotifications(
  tokens: string[],
  title: string,
  body: string,
  data?: PushNotificationData,
  dataByToken?: PushDataByToken
): Promise<PushBatchResult> {
  const dataFor = (token: string): PushNotificationData | undefined => {
    const extra = dataByToken?.get(token);
    if (!extra) return data;
    return { type: 'info', ...data, ...extra } as PushNotificationData;
  };
  const unique = [...new Set(tokens.filter(Boolean))];
  const batches: Record<string, any>[][] = [];
  for (let i = 0; i < unique.length; i += EXPO_BATCH_SIZE) {
    batches.push(
      unique
        .slice(i, i + EXPO_BATCH_SIZE)
        .map(token => buildExpoPushMessage(token, title, body, dataFor(token)))
    );
  }

  const total: PushBatchResult = { sent: 0, failed: 0, invalidTokens: [] };
  let next = 0;
  const worker = async () => {
    while (next < batches.length) {
      const batch = batches[next++];
      const result = await postBatch(batch);
      total.sent += result.sent;
      total.failed += result.failed;
      total.invalidTokens.push(...result.invalidTokens);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(EXPO_CONCURRENCY, batches.length) }, worker)
  );
  return total;
}
