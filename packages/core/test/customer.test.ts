import { describe, expect, it } from 'vitest';
import { OrderInputSchema } from '../src';

const customer = OrderInputSchema.shape.customer;
const base = { name: 'Ana López', phone: '81 1234 5678' };

describe('datos del cliente', () => {
  it('pide el correo: ahí le llega la liga de su pedido', () => {
    const r = customer.safeParse({ ...base, email: '' });
    expect(r.success).toBe(false);
    expect(r.error?.issues[0]?.path).toEqual(['email']);
    expect(r.error?.issues[0]?.message).toMatch(/liga de tu pedido/);
    expect(customer.safeParse(base).success).toBe(false);
  });

  it('rechaza un correo mal escrito', () => {
    const r = customer.safeParse({ ...base, email: 'ana@' });
    expect(r.success).toBe(false);
    expect(r.error?.issues[0]?.message).toBe('correo no válido');
  });

  it('limpia espacios y mayúsculas del correo', () => {
    const r = customer.parse({ ...base, email: '  Ana.Lopez@Gmail.com ' });
    expect(r.email).toBe('ana.lopez@gmail.com');
  });
});
