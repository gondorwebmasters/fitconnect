import moment from 'moment-timezone';

import { APP_TIME_ZONE } from '../constants/timezone';

/** Sin zona, para que un texto así se lea en la que se le indique. */
const WALL_CLOCK = 'YYYY-MM-DDTHH:mm:ss.SSS';

/**
 * La fecha en la zona horaria de los gimnasios, para leer su día o compararlo:
 * no depende de la zona del servidor ni de la que `moment` tenga por defecto.
 *
 * @remarks Al comparar por día manda la zona de quien compara, no la del
 * argumento. Un texto sin zona se lee como hora de los gimnasios.
 */
export function inBusinessZone(
  date: Date | string = new Date()
): moment.Moment {
  return moment.tz(date, APP_TIME_ZONE);
}

/** Las 00:00 del día de `date` en los gimnasios. */
export function startOfBusinessDay(date?: Date | string): Date {
  return inBusinessZone(date).startOf('day').toDate();
}

/**
 * Suma tiempo de calendario conservando la hora local de los gimnasios, también
 * al cambiar al horario de verano o de invierno.
 *
 * @remarks Un día que no existe en el mes de destino pasa al siguiente, como en
 * `Date`: 31 de enero + 1 mes = 3 de marzo. No se usa `moment.add`, que lo
 * recortaría al 28 de febrero.
 */
export function addBusinessTime(
  date: Date,
  { years = 0, months = 0, days = 0 }
): Date {
  const local = inBusinessZone(date);
  const wallClock = moment.utc(
    Date.UTC(
      local.year() + years,
      local.month() + months,
      local.date() + days,
      local.hour(),
      local.minute(),
      local.second(),
      local.millisecond()
    )
  );
  return inBusinessZone(wallClock.format(WALL_CLOCK)).toDate();
}
