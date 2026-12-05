import { describe, expect, it } from 'vitest';
import { dailySummary, defaultSettings, type SummaryOrder } from '../src';

// Sábado 5 de diciembre de 2026, 7:31 en Monterrey.
const now = new Date('2026-12-05T13:31:00Z');
const o = (over: Partial<SummaryOrder>): SummaryOrder => ({
  code: 'CC-AAAA',
  status: 'confirmed',
  slot: { date: '2026-12-05', time: '10:00' },
  drinks: 12,
  customerName: 'Ana',
  totalCents: 84200,
  paidCents: 42100,
  paymentMethod: 'transfer',
  proofUploadedAt: null,
  expiresAt: null,
  ...over,
});

describe('resumen diario del equipo', () => {
  it('sin nada que contar no manda mensaje', () => {
    expect(dailySummary([], now, defaultSettings)).toBeNull();
    expect(
      dailySummary([o({ slot: { date: '2026-12-09', time: '10:00' } })], now, defaultSettings),
    ).toBeNull();
  });

  it('lista hoy y mañana por hora, con lo que falta cobrar', () => {
    const text = dailySummary(
      [
        o({ code: 'CC-B', slot: { date: '2026-12-05', time: '12:30' }, status: 'ready', paidCents: 84200 }),
        o({ code: 'CC-A' }),
        o({ code: 'CC-C', slot: { date: '2026-12-06', time: '09:00' }, drinks: 6 }),
      ],
      now,
      defaultSettings,
    );
    expect(text).toContain('Resumen · sábado, 5 de diciembre');
    expect(text).toContain('Hoy: 2 pedidos · 24 bebidas');
    expect(text).toMatch(
      /• 10:00 CC-A · 12 · Ana · por preparar · cobrar \$421\n• 12:30 CC-B · 12 · Ana · listo$/m,
    );
    expect(text).toContain('Mañana: 1 pedido · 6 bebidas');
  });

  it('avisa comprobantes por revisar y transferencias por vencer', () => {
    const text = dailySummary(
      [
        o({
          code: 'CC-R',
          status: 'pending_payment',
          paidCents: 0,
          slot: { date: '2026-12-20', time: '10:00' },
          proofUploadedAt: '2026-12-05T01:00:00Z',
        }),
        o({
          code: 'CC-V',
          status: 'pending_payment',
          paidCents: 0,
          slot: { date: '2026-12-20', time: '10:00' },
          expiresAt: '2026-12-05T20:00:00Z',
        }),
        o({
          code: 'CC-L',
          status: 'pending_payment',
          paidCents: 0,
          slot: { date: '2026-12-20', time: '10:00' },
          expiresAt: '2026-12-08T20:00:00Z',
        }),
      ],
      now,
      defaultSettings,
    );
    expect(text).toContain('Hoy: sin entregas.');
    expect(text).toContain('📎 Comprobantes por revisar: CC-R');
    expect(text).toContain('vencen en menos de 24 h: CC-V');
    expect(text).not.toContain('CC-L');
  });
});
