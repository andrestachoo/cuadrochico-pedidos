import { describe, expect, it } from 'vitest';
import {
  defaultSettings,
  needsProofReminder,
  PROOF_MAX_BYTES,
  proofChannels,
  proofDeadline,
  proofProblemMessage,
  proofUploadProblem,
  type Settings,
  transferExpiresAt,
  transferNextSteps,
  transferProblem,
  transferTooLateMessage,
} from '../src';

const settings: Settings = structuredClone(defaultSettings);
// Entrega: sábado 5 de diciembre de 2026, 12:00 en Monterrey = 18:00 UTC.
const slot = { date: '2026-12-05', time: '12:00' };
const delivery = Date.parse('2026-12-05T18:00:00Z');
const hoursBefore = (h: number) => new Date(delivery - h * 3600_000);

describe('plazo del comprobante (72 h antes de la entrega)', () => {
  it('el comprobante debe llegar 72 h antes', () => {
    expect(settings.payments.transfer.proofLeadHours).toBe(72);
    expect(proofDeadline(slot, settings).toISOString()).toBe('2026-12-02T18:00:00.000Z');
  });

  it('la transferencia se ofrece solo si quedan al menos 2 h para mandar el comprobante', () => {
    expect(transferProblem(slot, hoursBefore(100), settings)).toBeNull();
    expect(transferProblem(slot, hoursBefore(74), settings)).toBeNull();
    expect(transferProblem(slot, hoursBefore(73), settings)).toBe('too_late');
    expect(transferProblem(slot, hoursBefore(48), settings)).toBe('too_late');
    expect(transferTooLateMessage(settings)).toMatch(/72 horas antes de la entrega/);
  });

  it('solo sugiere Mercado Pago si está activo', () => {
    const on = structuredClone(settings);
    on.payments.mercadopago.enabled = true;
    const off = structuredClone(settings);
    off.payments.mercadopago.enabled = false;
    expect(transferTooLateMessage(on)).toContain('Paga con Mercado Pago');
    expect(transferTooLateMessage(off)).not.toContain('Mercado Pago');
    expect(transferTooLateMessage(off)).toContain('Elige una fecha más adelante.');
  });

  it('el apartado sin comprobante dura unpaidHoldHours, pero nunca pasa del límite del comprobante', () => {
    // Pedido con mucha anticipación: vence a las 12 h.
    expect(transferExpiresAt(hoursBefore(200), slot, settings).getTime()).toBe(hoursBefore(188).getTime());
    // Pedido a 75 h: vence al llegar al límite de 72 h, no a las 12 h.
    expect(transferExpiresAt(hoursBefore(75), slot, settings).getTime()).toBe(hoursBefore(72).getTime());
  });

  it('se puede configurar otra anticipación', () => {
    const s = structuredClone(settings);
    s.payments.transfer.proofLeadHours = 24;
    expect(proofDeadline(slot, s).toISOString()).toBe('2026-12-04T18:00:00.000Z');
    expect(transferProblem(slot, hoursBefore(48), s)).toBeNull();
  });
});

describe('subir comprobante', () => {
  const order = {
    paymentMethod: 'transfer' as const,
    status: 'pending_payment' as const,
    slot,
    expiresAt: hoursBefore(80).toISOString(),
  };
  const jpg = { contentType: 'image/jpeg', size: 200_000 };

  it('acepta fotos y PDF dentro del plazo', () => {
    expect(proofUploadProblem(order, jpg, hoursBefore(90), settings)).toBeNull();
    expect(
      proofUploadProblem(order, { contentType: 'application/pdf', size: 900_000 }, hoursBefore(90), settings),
    ).toBeNull();
  });

  it('rechaza después del apartado o del límite de 72 h', () => {
    expect(proofUploadProblem(order, jpg, hoursBefore(79), settings)).toBe('too_late');
    const sinApartado = { ...order, expiresAt: null };
    expect(proofUploadProblem(sinApartado, jpg, hoursBefore(73), settings)).toBeNull();
    expect(proofUploadProblem(sinApartado, jpg, hoursBefore(71), settings)).toBe('too_late');
  });

  it('rechaza Mercado Pago, pedidos que ya no esperan pago, tipos raros y archivos grandes o vacíos', () => {
    const now = hoursBefore(90);
    expect(proofUploadProblem({ ...order, paymentMethod: 'mercadopago' }, jpg, now, settings)).toBe(
      'not_transfer',
    );
    expect(proofUploadProblem({ ...order, status: 'confirmed' }, jpg, now, settings)).toBe('invalid_status');
    expect(proofUploadProblem({ ...order, status: 'expired' }, jpg, now, settings)).toBe('invalid_status');
    expect(proofUploadProblem(order, { contentType: 'text/html', size: 10 }, now, settings)).toBe('bad_type');
    expect(proofUploadProblem(order, { contentType: 'image/png', size: 0 }, now, settings)).toBe('empty');
    expect(
      proofUploadProblem(order, { contentType: 'image/png', size: PROOF_MAX_BYTES + 1 }, now, settings),
    ).toBe('too_big');
    expect(proofProblemMessage('too_big', settings)).toMatch(/1.5 MB/);
  });
});

describe('pasos a seguir después de transferir', () => {
  it('dice cómo pagar, dónde mandar el comprobante y que el pedido se acepta al revisarlo', () => {
    const steps = transferNextSteps(settings, {
      code: 'AB12',
      amount: '$500.00',
      deadline: 'miércoles 2 de diciembre, 12:00',
    });
    expect(steps).toHaveLength(3);
    expect(steps[0]).toMatch(/\$500\.00.*AB12 como concepto/);
    expect(steps[1]).toBe(
      'Mándanos una captura del comprobante por Instagram a @cuadrochicocafe o por correo a cuadrochicocafe@gmail.com, con tu código AB12.',
    );
    expect(steps[2]).toMatch(
      /aceptado cuando revisemos el comprobante.*miércoles 2 de diciembre, 12:00; si no llega a tiempo/,
    );
  });

  it('sin Instagram ni correo, pide responder el correo del pedido', () => {
    const s = structuredClone(settings);
    s.contact.instagram = '';
    s.contact.email = '';
    const steps = transferNextSteps(s, { code: 'AB12', amount: '$1', deadline: 'x' });
    expect(steps[1]).toMatch(/respondiendo el correo de tu pedido, con tu código AB12/);
    expect(proofChannels(s, 'AB12')).toEqual([]);
  });

  it('da ligas para mandar el comprobante por Instagram y por correo, con el código del pedido', () => {
    const [ig, mail] = proofChannels(settings, 'CC-7K3Q');
    expect(ig).toEqual({
      kind: 'instagram',
      label: 'Mandar por Instagram',
      url: 'https://ig.me/m/cuadrochicocafe',
    });
    expect(mail?.kind).toBe('email');
    const url = new URL(mail?.url ?? '');
    expect(url.protocol).toBe('mailto:');
    expect(url.pathname).toBe('cuadrochicocafe@gmail.com');
    expect(url.searchParams.get('subject')).toBe('Comprobante del pedido CC-7K3Q');
    expect(url.searchParams.get('body')).toMatch(/pedido CC-7K3Q/);
  });
});

describe('recordatorio del comprobante', () => {
  const now = new Date('2026-12-01T12:00:00Z');
  const h = (n: number) => new Date(now.getTime() + n * 3600_000).toISOString();
  const base = {
    paymentMethod: 'transfer' as const,
    status: 'pending_payment' as const,
    createdAt: h(-9),
    expiresAt: h(2),
    proofUploadedAt: null,
  };

  it('toca cuando faltan 3 h o menos para vencer y no hay comprobante', () => {
    expect(needsProofReminder(base, now)).toBe(true);
    expect(needsProofReminder({ ...base, expiresAt: h(3) }, now)).toBe(true);
    expect(needsProofReminder({ ...base, expiresAt: h(4) }, now)).toBe(false);
    expect(needsProofReminder({ ...base, expiresAt: h(-1) }, now)).toBe(false);
  });

  it('no toca si ya subió comprobante, si no es transferencia, si ya no espera pago o si acaba de pedir', () => {
    expect(needsProofReminder({ ...base, proofUploadedAt: h(-1) }, now)).toBe(false);
    expect(needsProofReminder({ ...base, paymentMethod: 'mercadopago' }, now)).toBe(false);
    expect(needsProofReminder({ ...base, status: 'confirmed' }, now)).toBe(false);
    expect(needsProofReminder({ ...base, createdAt: h(-0.5) }, now)).toBe(false);
  });
});
