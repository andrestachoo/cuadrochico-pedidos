-- Pedidos de mayoreo mandados al POS (PoloTab). Una fila por pedido de la tienda que ya se intentó mandar.
-- El borrador se crea al confirmarse el pago y se publica la mañana de la entrega; después el POS manda.
CREATE TABLE polotab_orders (
  order_code TEXT PRIMARY KEY REFERENCES orders (code),
  -- UUID v4 del pedido en PoloTab; también es la semilla de los ids de líneas y pagos (core/polotab.ts).
  polotab_id TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  -- Último borrador aceptado por PoloTab y lo pagado que llevaba (si cambia antes de publicar, se reenvía).
  sent_at TEXT,
  sent_paid_cents INTEGER,
  published_at TEXT,
  -- Se borró (borrador) o anuló (publicado) en PoloTab porque el pedido se canceló en la tienda.
  closed_at TEXT,
  -- Lo último que se vio en el POS.
  pos_status TEXT NOT NULL DEFAULT '',
  pos_paid_cents INTEGER NOT NULL DEFAULT 0,
  tried_at TEXT,
  error TEXT NOT NULL DEFAULT '',
  -- Para avisar una sola vez: el último error avisado y lo pagado en la tienda que el POS no tenía.
  error_alerted TEXT NOT NULL DEFAULT '',
  late_paid_alerted INTEGER NOT NULL DEFAULT 0
);
