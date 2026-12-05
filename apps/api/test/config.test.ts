import { env } from 'cloudflare:test';
import type { AdminConfigResponse, AdminTestResponse, StaffLoginResponse } from '@cuadrochico/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { call, mockOutbound, type Outbound, STAFF, testEnv } from './helpers';

let out: Outbound;
beforeEach(async () => {
  out = mockOutbound();
  await env.DB.prepare('DELETE FROM staff_logins').run();
});
afterEach(() => {
  vi.restoreAllMocks();
});

async function session(who: { name: string; pin: string }): Promise<string> {
  const res = await call('/api/staff/login', { method: 'POST', json: who });
  return ((await res.json()) as StaffLoginResponse).token;
}
const as = (token: string, path: string, init: RequestInit & { json?: unknown } = {}, e = testEnv()) =>
  call(path, { ...init, headers: { authorization: `Bearer ${token}` } }, e);

async function checks(e = testEnv()) {
  const res = await as(await session(STAFF.manager), '/api/admin/estado', {}, e);
  expect(res.status).toBe(200);
  const body = (await res.json()) as AdminConfigResponse;
  return Object.fromEntries(body.checks.map((c) => [c.key, c]));
}

describe('estado de la configuración', () => {
  it('dice qué está listo sin mostrar ningún secreto', async () => {
    const res = await as(await session(STAFF.manager), '/api/admin/estado');
    const text = await res.text();
    for (const secret of ['TEST-mp-token', 'bot-token', 're_prueba', '012345678901234567', 'private_key'])
      expect(text).not.toContain(secret);
    const c = await checks();
    expect(c.transfer?.status).toBe('ok');
    expect(c.mercadopago?.status).toBe('ok');
    expect(c.email).toMatchObject({ status: 'ok', detail: expect.stringContaining('Resend') });
    expect(c.telegram?.status).toBe('ok');
    expect(c.staff?.detail).toMatch(/personas pueden entrar/);
    expect(c.turnstile?.status).toBe('warn');
  });

  it('dice exactamente qué secreto falta', async () => {
    const c = await checks(
      testEnv({
        TRANSFER_CLABE: undefined,
        RESEND_API_KEY: undefined,
        GMAIL_CLIENT_ID: 'id',
        GMAIL_CLIENT_SECRET: 's',
      }),
    );
    expect(c.transfer).toMatchObject({ status: 'off', detail: 'No se ofrece. Falta: TRANSFER_CLABE.' });
    expect(c.email).toMatchObject({
      status: 'off',
      detail: 'No se mandan. Para Gmail falta: GMAIL_REFRESH_TOKEN.',
    });
    const bad = await checks(testEnv({ TRANSFER_CLABE: '1234' }));
    expect(bad.transfer?.status).toBe('warn');
  });

  it('un barista no lo puede ver', async () => {
    const res = await as(await session(STAFF.barista), '/api/admin/estado');
    expect(res.status).toBe(403);
  });
});

describe('mensajes de prueba', () => {
  it('manda un Telegram de prueba', async () => {
    const res = await as(await session(STAFF.manager), '/api/admin/estado/prueba', {
      method: 'POST',
      json: { channel: 'telegram' },
    });
    expect(((await res.json()) as AdminTestResponse).ok).toBe(true);
    expect(out.telegram.at(-1)).toMatch(/Mensaje de prueba de Rudy/);
  });

  it('manda un correo de prueba y explica si falla', async () => {
    const token = await session(STAFF.manager);
    const ok = (await (
      await as(token, '/api/admin/estado/prueba', {
        method: 'POST',
        json: { channel: 'email', to: 'yo@example.com' },
      })
    ).json()) as AdminTestResponse;
    expect(ok).toEqual({ ok: true, detail: expect.stringContaining('yo@example.com') });
    expect(out.mails.at(-1)?.to).toEqual(['yo@example.com']);
    out.mailStatus = 403;
    const bad = (await (
      await as(token, '/api/admin/estado/prueba', {
        method: 'POST',
        json: { channel: 'email', to: 'yo@example.com' },
      })
    ).json()) as AdminTestResponse;
    expect(bad.ok).toBe(false);
    expect(bad.detail).toMatch(/^No se pudo mandar/);
  });
});
