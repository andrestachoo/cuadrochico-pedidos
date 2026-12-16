# Cambios · pedidos de mayoreo

Versiones con [semver](https://semver.org/lang/es/): **mayor** si cambia algo que el equipo o los clientes tienen que
hacer distinto, **menor** para funciones nuevas, **parche** para arreglos. Las tres partes del monorepo
(`packages/core`, `apps/api`, `apps/web`) llevan la misma versión.

## 1.1.0 · precios desde PoloTab

**Para el equipo**

- Los precios de mayoreo salen del POS: si cambias el precio de una bebida, una leche o un jarabe en el
  Backoffice de PoloTab, la tienda lo cobra en máximo 15 minutos (al momento si el webhook está configurado).
  Los pedidos que ya estaban hechos conservan su precio. El descuento por volumen sigue igual.
- Telegram avisa cada cambio de precio, si algún producto ya no se pudo leer (se queda el precio anterior) y si
  PoloTab lleva más de 24 h sin responder.
- «Estado de la configuración» en el admin muestra cuándo se leyeron los precios por última vez.
- Sin la llave de PoloTab, todo sigue como antes (precios de `menu.json`).

**Para clientes**

- Ningún cambio visible: los precios de hoy son los mismos en la tienda y en el POS.

## 1.0.0 · lanzamiento

Primera versión abierta a clientes.

**Para clientes**

- Menú con opciones, carrito y descuento por volumen (5 % desde 6, 10 % desde 12, 15 % desde 24).
- Calendario con la anticipación según el tamaño del pedido, sin días cerrados ni feriados oficiales.
- Pago con anticipo o total, por transferencia (comprobante por Instagram o correo) o Mercado Pago.
- Página del pedido con su avance, datos de pago, dirección con liga a Maps y cancelación en plazo.
- Correos en cada paso: pedido recibido, falta comprobante, pago recibido, recordatorio un día antes, listo,
  entregado, cancelado (con el reembolso) y vencido. Todos con recibo y botón «Ver mi pedido».
- Aviso de privacidad.

**Para el equipo**

- Admin con login por PIN y roles (gerente y barista), en celular y escritorio, claro y oscuro.
- Reembolso automático por Mercado Pago al cancelar en plazo, también desde el admin.
- Avisos por Telegram, eventos en Google Calendar y resumen diario.

**Seguridad (revisión previa al lanzamiento)**

- Login del equipo: bloqueo que crece con cada ronda de intentos fallidos (hasta 24 h); los nombres que no son
  del equipo no se guardan.
- Script de PINs: 6 a 8 dígitos, sin PINs obvios ni PINs cuya huella quedó publicada en el historial de git.
- Tope de 5 pedidos sin pagar por cliente (mismo correo o teléfono) para que nadie acapare horarios.
- Respuestas de la API sin caché y sin mandar la URL con el token a otros sitios.
- Encabezados de seguridad en la web: CSP, sin iframes de otros sitios (salvo el admin dentro de la app del
  equipo), sin referer a sitios externos, HSTS.
