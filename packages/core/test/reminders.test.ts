import { describe, expect, it } from 'vitest';
import { defaultSettings, deliveryInstant, needsSlotReminder, type Settings, slotDayWord } from '../src';

const settings: Settings = structuredClone(defaultSettings);
// Sábado 12 de diciembre de 2026, 10:30 en Monterrey (16:30 UTC).
const slot = { date: '2026-12-12', time: '10:30' };
const delivery = deliveryInstant(slot, settings).getTime();
const hoursBefore = (h: number) => new Date(delivery - h * 3600_000);
const createdAt = hoursBefore(96);

describe('recordatorio de la entrega', () => {
  it('sale el día anterior a pedidos pagados', () => {
    expect(needsSlotReminder({ status: 'confirmed', createdAt, slot }, hoursBefore(24), settings)).toBe(true);
    expect(needsSlotReminder({ status: 'ready', createdAt, slot }, hoursBefore(3), settings)).toBe(true);
  });

  it('no sale antes de 24 h, a menos de una hora, ni a pedidos sin pagar o cerrados', () => {
    expect(needsSlotReminder({ status: 'confirmed', createdAt, slot }, hoursBefore(25), settings)).toBe(
      false,
    );
    expect(needsSlotReminder({ status: 'confirmed', createdAt, slot }, hoursBefore(0.5), settings)).toBe(
      false,
    );
    for (const status of ['pending_payment', 'completed', 'cancelled', 'expired'] as const)
      expect(needsSlotReminder({ status, createdAt, slot }, hoursBefore(20), settings)).toBe(false);
  });

  it('no se le manda a quien acaba de pedir', () => {
    expect(
      needsSlotReminder({ status: 'confirmed', createdAt: hoursBefore(26), slot }, hoursBefore(20), settings),
    ).toBe(false);
    expect(
      needsSlotReminder({ status: 'confirmed', createdAt: hoursBefore(32), slot }, hoursBefore(20), settings),
    ).toBe(true);
  });

  it('dice «hoy» o «mañana» con la fecha de Monterrey', () => {
    // Viernes 11 a las 20:00 en Monterrey ya es sábado en UTC: sigue siendo «mañana».
    expect(slotDayWord(slot, new Date('2026-12-12T02:00:00Z'), settings)).toBe('mañana');
    expect(slotDayWord(slot, new Date('2026-12-12T13:00:00Z'), settings)).toBe('hoy');
    expect(slotDayWord(slot, new Date('2026-12-10T13:00:00Z'), settings)).toBeNull();
  });
});
