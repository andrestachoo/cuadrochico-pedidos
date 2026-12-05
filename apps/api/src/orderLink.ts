import type { Env } from './env';
import type { OrderRow } from './orders';
import { hmacSha256Hex, newAccessToken, safeEqual, sha256Hex } from './security';

/**
 * Token de acceso del cliente. Se deriva del código del pedido con ADMIN_TOKEN, así el servidor puede volver a
 * armar la liga del pedido en correos posteriores (pago recibido, listo, cancelado…) sin guardar el token: en la
 * base solo queda su huella, como siempre. Sin ADMIN_TOKEN se usa uno al azar (solo el primer correo trae liga).
 * Si ADMIN_TOKEN cambia, las ligas nuevas de pedidos anteriores dejan de salir, pero las ya enviadas siguen.
 */
export async function orderAccessToken(env: Env, code: string): Promise<string> {
  if (!env.ADMIN_TOKEN) return newAccessToken();
  return (await hmacSha256Hex(env.ADMIN_TOKEN, `pedido:${code}`)).slice(0, 40);
}

export const orderUrl = (base: string, code: string, token: string) =>
  `${base.replace(/\/+$/, '')}/pedido/${encodeURIComponent(code)}?t=${token}`;

/** Liga del pedido para un correo posterior, o `null` si no se puede armar (pedido con token al azar, sin PUBLIC_URL). */
export async function orderLinkFor(env: Env, r: OrderRow): Promise<string | null> {
  if (!env.ADMIN_TOKEN || !env.PUBLIC_URL) return null;
  const token = await orderAccessToken(env, r.code);
  if (!safeEqual(await sha256Hex(token), r.token_hash)) return null;
  return orderUrl(env.PUBLIC_URL, r.code, token);
}
