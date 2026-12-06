/**
 * Pedidos sin pagar que puede tener abiertos una misma persona (mismo correo o teléfono) a la vez.
 * Cada uno aparta horario y capacidad hasta que vence: el tope evita que alguien los acapare.
 */
export const MAX_PENDING_ORDERS = 5;

export function tooManyPendingOrders(pending: number): boolean {
  return pending >= MAX_PENDING_ORDERS;
}

export function tooManyPendingMessage(contact: { instagram: string }): string {
  const ask = contact.instagram ? ` o escríbenos por Instagram a @${contact.instagram}` : '';
  return `Ya tienes ${MAX_PENDING_ORDERS} pedidos esperando pago. Paga o cancela alguno desde su enlace antes de hacer otro${ask}.`;
}
