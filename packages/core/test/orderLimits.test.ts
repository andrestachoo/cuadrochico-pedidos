import { describe, expect, it } from 'vitest';
import { MAX_PENDING_ORDERS, tooManyPendingMessage, tooManyPendingOrders } from '../src';

describe('tope de pedidos sin pagar por cliente', () => {
  it(`permite hasta ${MAX_PENDING_ORDERS} abiertos a la vez`, () => {
    expect(tooManyPendingOrders(MAX_PENDING_ORDERS - 1)).toBe(false);
    expect(tooManyPendingOrders(MAX_PENDING_ORDERS)).toBe(true);
  });

  it('el mensaje dice qué hacer y por dónde escribir', () => {
    expect(tooManyPendingMessage({ instagram: 'cuadrochicocafe' })).toContain('@cuadrochicocafe');
    expect(tooManyPendingMessage({ instagram: '' })).not.toContain('Instagram');
  });
});
