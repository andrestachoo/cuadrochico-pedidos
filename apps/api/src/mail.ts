/**
 * Correos al cliente. Dos formas, la primera que esté configurada:
 * - Gmail (gratis, mientras no haya dominio propio): la API de Gmail con el permiso que dio la cuenta de
 *   Cuadrochico una sola vez (GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET, GMAIL_REFRESH_TOKEN). Ver README.
 * - Resend (https://resend.com): RESEND_API_KEY y MAIL_FROM de un dominio verificado.
 * Sin ninguna no se manda nada. Igual que Telegram: si el envío falla, se registra y el pedido sigue.
 */

import type { Env } from './env';
import { timeout } from './http';
import { base64url } from './security';

export interface Mail {
  to: string;
  subject: string;
  text: string;
  html: string;
}

const gmailEnabled = (env: Env) =>
  !!env.GMAIL_CLIENT_ID && !!env.GMAIL_CLIENT_SECRET && !!env.GMAIL_REFRESH_TOKEN;
const resendEnabled = (env: Env) => !!env.RESEND_API_KEY && !!env.MAIL_FROM;

export const mailEnabled = (env: Env): boolean => gmailEnabled(env) || resendEnabled(env);

/** Regresa null si se mandó, o el motivo si no. */
export async function sendMail(env: Env, mail: Mail): Promise<string | null> {
  if (!mailEnabled(env)) return 'correo sin configurar';
  try {
    return gmailEnabled(env) ? await viaGmail(env, mail) : await viaResend(env, mail);
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

async function viaResend(env: Env, mail: Mail): Promise<string | null> {
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      from: env.MAIL_FROM,
      to: [mail.to],
      subject: mail.subject,
      text: mail.text,
      html: mail.html,
      ...(env.MAIL_REPLY_TO ? { reply_to: env.MAIL_REPLY_TO } : {}),
    }),
    signal: timeout(),
  });
  if (res.ok) return null;
  return `Resend ${res.status}: ${(await res.text()).slice(0, 200)}`;
}

// ---------- Gmail

let cachedToken: { token: string; expiresAt: number } | null = null;

/** Solo para pruebas. */
export function resetGmailTokenCache() {
  cachedToken = null;
}

async function gmailToken(env: Env): Promise<string> {
  if (cachedToken && cachedToken.expiresAt > Date.now() + 60_000) return cachedToken.token;
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: env.GMAIL_CLIENT_ID ?? '',
      client_secret: env.GMAIL_CLIENT_SECRET ?? '',
      refresh_token: env.GMAIL_REFRESH_TOKEN ?? '',
    }),
    signal: timeout(),
  });
  const body = (await res.json().catch(() => ({}))) as {
    access_token?: string;
    expires_in?: number;
    error?: string;
  };
  if (!res.ok || !body.access_token)
    throw new Error(
      body.error === 'invalid_grant'
        ? 'Gmail: el permiso venció o se quitó; hay que generar otro GMAIL_REFRESH_TOKEN (ver README)'
        : `Gmail: no se pudo obtener acceso (${res.status} ${body.error ?? ''})`.trim(),
    );
  cachedToken = { token: body.access_token, expiresAt: Date.now() + (body.expires_in ?? 3600) * 1000 };
  return body.access_token;
}

const enc = new TextEncoder();
const b64 = (s: string) => {
  let bin = '';
  for (const b of enc.encode(s)) bin += String.fromCharCode(b);
  return btoa(bin);
};
/** Encabezado con acentos (RFC 2047). */
const word = (s: string) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${b64(s)}?=`);
/** "Cuadrochico <a@b.mx>" → nombre codificado + dirección. Sin nombre, la dirección tal cual. */
const address = (s: string) => {
  const m = s.trim().match(/^(.*)<([^>]+)>$/);
  const name = m?.[1]?.trim().replace(/^"|"$/g, '');
  return m && name ? `${word(name)} <${m[2]?.trim()}>` : s.trim();
};
const body64 = (s: string) => b64(s).replace(/.{76}/g, '$&\r\n');
const clean = (s: string) => s.replace(/[\r\n]+/g, ' ');

/** Mensaje MIME con versión de texto y HTML, como lo pide la API de Gmail. */
export function buildMime(from: string | undefined, replyTo: string | undefined, mail: Mail): string {
  const boundary = `cc-${crypto.randomUUID()}`;
  const head = [
    ...(from ? [`From: ${address(clean(from))}`] : []),
    `To: ${clean(mail.to)}`,
    ...(replyTo ? [`Reply-To: ${clean(replyTo)}`] : []),
    `Subject: ${word(clean(mail.subject))}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
  ];
  const part = (type: string, content: string) =>
    [
      `--${boundary}`,
      `Content-Type: ${type}; charset=UTF-8`,
      'Content-Transfer-Encoding: base64',
      '',
      body64(content),
    ].join('\r\n');
  return [
    ...head,
    '',
    part('text/plain', mail.text),
    part('text/html', mail.html),
    `--${boundary}--`,
    '',
  ].join('\r\n');
}

async function viaGmail(env: Env, mail: Mail): Promise<string | null> {
  const token = await gmailToken(env);
  const raw = base64url(enc.encode(buildMime(env.MAIL_FROM, env.MAIL_REPLY_TO, mail)));
  const res = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ raw }),
    signal: timeout(),
  });
  if (res.ok) return null;
  if (res.status === 401) cachedToken = null;
  return `Gmail ${res.status}: ${(await res.text()).slice(0, 200)}`;
}
