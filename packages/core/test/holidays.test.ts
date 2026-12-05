import { describe, expect, it } from 'vitest';
import {
  dayAvailability,
  defaultSettings,
  holidayOn,
  mexicanHolidays,
  type Settings,
  slotProblemMessage,
} from '../src';

describe('feriados oficiales de México', () => {
  it('calcula los lunes móviles y las fechas fijas', () => {
    expect(mexicanHolidays(2027).map((h) => h.date)).toEqual([
      '2027-01-01',
      '2027-02-01',
      '2027-03-15',
      '2027-05-01',
      '2027-09-16',
      '2027-11-15',
      '2027-12-25',
    ]);
    expect(mexicanHolidays(2026).map((h) => h.date)).toContain('2026-11-16');
  });

  it('el 1 de octubre solo cuando cambia la presidencia (cada 6 años desde 2024)', () => {
    expect(holidayOn('2030-10-01')).toBe('Transmisión del Poder Ejecutivo');
    expect(holidayOn('2027-10-01')).toBeNull();
  });

  it('dice el nombre del feriado y null en días normales', () => {
    expect(holidayOn('2027-03-15')).toBe('Natalicio de Benito Juárez');
    expect(holidayOn('2027-03-16')).toBeNull();
  });
});

describe('sin entregas en feriados', () => {
  const settings: Settings = structuredClone(defaultSettings);
  const now = new Date('2027-01-05T12:00:00-06:00');

  it('el día feriado no tiene horarios y se explica por qué', () => {
    // 1 de febrero de 2027 es lunes: normalmente hay entregas.
    const day = dayAvailability('2027-02-01', now, settings);
    expect(day).toEqual({ date: '2027-02-01', slots: [], problem: 'holiday' });
    expect(slotProblemMessage('holiday', settings)).toMatch(/feriados no hacemos entregas/);
    expect(dayAvailability('2027-02-02', now, settings).problem).toBeUndefined();
  });

  it('se puede apagar con closeOnHolidays', () => {
    const s = structuredClone(settings);
    s.closeOnHolidays = false;
    expect(dayAvailability('2027-02-01', now, s).problem).toBeUndefined();
  });
});
