-- Comprobantes de transferencia que sube el cliente. Uno por pedido (el último que subió).
-- Se guardan en D1 (sin R2, para seguir en el plan gratis): la web comprime las fotos y el límite es 1.5 MB.

ALTER TABLE orders ADD COLUMN proof_uploaded_at TEXT;

CREATE TABLE order_proofs (
  order_code TEXT PRIMARY KEY REFERENCES orders (code),
  uploaded_at TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size INTEGER NOT NULL,
  data BLOB NOT NULL
);
