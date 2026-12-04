/**
 * Correos al cliente con Resend (https://resend.com). Sin RESEND_API_KEY o MAIL_FROM no se manda nada.
 * Igual que Telegram: si el envío falla, se registra y el flujo del pedido sigue.
 */
import type { Env } from './env';

export interface Mail {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export const mailEnabled = (env: Env): boolean => !!env.RESEND_API_KEY && !!env.MAIL_FROM;

/** Regresa null si se mandó, o el motivo si no. */
export async function sendMail(env: Env, mail: Mail): Promise<string | null> {
  if (!mailEnabled(env)) return 'correo sin configurar';
  try {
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
    });
    if (res.ok) return null;
    return `Resend ${res.status}: ${(await res.text()).slice(0, 200)}`;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}
