import { env } from 'cloudflare:test';
import type { CreateOrderResponse } from '@cuadrochico/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DAILY_SUMMARY_CRON } from '../src/summary';
import { call, mockOutbound, type Outbound, orderInput, runCron, testEnv } from './helpers';

let out: Outbound;
beforeEach(() => {
  out = mockOutbound();
});
afterEach(() => {
  vi.restoreAllMocks();
});

async function create() {
  const res = await call('/api/orders', { method: 'POST', json: orderInput() });
  return (await res.json()) as CreateOrderResponse;
}

describe('resumen diario por Telegram', () => {
  it('el cron diario manda el resumen; el de cada 15 min no', async () => {
    const created = await create();
    // Lo pasamos a hoy, ya pagado.
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Monterrey' }).format(new Date());
    await env.DB.prepare(
      "UPDATE orders SET slot_date = ?, slot_time = '23:30', status = 'confirmed' WHERE code = ?",
    )
      .bind(today, created.order.code)
      .run();
    out.telegram.length = 0;
    await runCron();
    expect(out.telegram.filter((t) => t.includes('Resumen'))).toHaveLength(0);
    await runCron(testEnv(), DAILY_SUMMARY_CRON);
    const msg = out.telegram.find((t) => t.includes('Resumen'));
    expect(msg).toContain('Hoy: 1 pedido · 12 bebidas');
    expect(msg).toContain(created.order.code);
  });

  it('sin pedidos no manda nada', async () => {
    await runCron(testEnv(), DAILY_SUMMARY_CRON);
    expect(out.telegram).toHaveLength(0);
  });
});
