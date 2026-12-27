import { addBusinessTime, startOfBusinessDay } from '../business-time.util';

/**
 * En un servidor en la zona de los gimnasios —la de estos tests— el resultado es
 * el que siempre dio `Date`. En otra zona lo cubre `subscription.utc-server`.
 */
describe('business time, on a server in the time zone of the gyms', () => {
  /** Cada 7 h durante cinco años: todas las horas, bisiesto y cambios de hora. */
  const instants = Array.from(
    { length: Math.floor((5 * 365 * 24) / 7) },
    (_, i) => new Date(Date.UTC(2026, 0, 1, i * 7, 30))
  );

  const mismatches = (
    amount: Parameters<typeof addBusinessTime>[1],
    native: (date: Date) => void
  ) =>
    instants.filter(instant => {
      const expected = new Date(instant);
      native(expected);
      return addBusinessTime(instant, amount).getTime() !== expected.getTime();
    });

  it.each([1, 7, 14, 30, 90])('adds %i days as Date did', days => {
    expect(mismatches({ days }, d => d.setDate(d.getDate() + days))).toEqual(
      []
    );
  });

  it.each([1, 2, 3, 6, 11])('adds %i months as Date did', months => {
    expect(
      mismatches({ months }, d => d.setMonth(d.getMonth() + months))
    ).toEqual([]);
  });

  it.each([1, 2])('adds %i years as Date did', years => {
    expect(
      mismatches({ years }, d => d.setFullYear(d.getFullYear() + years))
    ).toEqual([]);
  });

  it('starts the day at midnight, also on the days the clock changes', () => {
    expect(startOfBusinessDay(new Date('2026-03-29T10:00Z'))).toEqual(
      new Date('2026-03-28T23:00Z')
    );
    expect(startOfBusinessDay('2026-10-25')).toEqual(
      new Date('2026-10-24T22:00Z')
    );
  });
});
