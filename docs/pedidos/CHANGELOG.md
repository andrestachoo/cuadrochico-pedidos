# Cambios · pedidos de mayoreo

Versiones con [semver](https://semver.org/lang/es/): **mayor** si cambia algo que el equipo o los clientes tienen que
hacer distinto, **menor** para funciones nuevas, **parche** para arreglos. Las tres partes del monorepo
(`packages/core`, `apps/api`, `apps/web`) llevan la misma versión.

## 1.5.0 · el pedido en el POS cuando se prepara

**Para el equipo**

- Los pedidos aparecen en el POS a la **hora de apertura** del día en que se preparan, no a las 7:00 (el POS
  está apagado a esa hora). Con 24 bebidas o menos es el día de la entrega; con más de 24, o si la entrega es en
  la primera hora después de abrir, el último día abierto antes de la entrega. Se saltan los días cerrados
  y los festivos.
- La nota del pedido en el POS dice el día y la hora de entrega (o de recoger) y que todo va **sin hielo**.

**Para clientes**

- El jarabe de plátano ahora se llama **Banana**, como en la barra.

## 1.4.1 · el botón del POS desde que se marca pagado

**Para el equipo**

- Arreglo: al marcar un pedido pagado, la tarjeta no mostraba la línea de PoloTab ni **Mandar al POS ahora**
  hasta recargar la página. Ahora salen desde el primer momento.

## 1.4.0 · el pedido en el POS, desde el admin

**Para el equipo**

- Cada pedido pagado dice en su tarjeta del admin cómo va en PoloTab: borrador (y a qué hora lo ve la barra), ya
  en el POS, quitado del POS, o el error si PoloTab falló.
- Botón **Mandar al POS ahora** (solo gerentes): publica el borrador en la vista de entregas del POS sin esperar
  a las 7:00 del día de la entrega. Sirve para probar o para adelantar un pedido. Pide confirmación.

## 1.3.2 · pulido

**Para clientes**

- Si ya tienes varios pedidos sin pagar, la tienda ahora te dice exactamente eso en vez de un error genérico.

**Para el equipo**

- Arreglo: los pedidos pagados se quedaban atorados como borrador con «PoloTab calculó un total de −$…». PoloTab
  no suma las bebidas de un borrador, así que ese total no sirve para comparar. Ahora el total se revisa al
  publicar, la mañana de la entrega, y si no cuadra llega un aviso a Telegram. Los pedidos atorados se arreglan
  solos en la siguiente revisión (cada 15 minutos).
- Toda llamada a otro servicio (Mercado Pago, PoloTab, correo, Telegram, calendario) se corta a los 10 segundos
  en lugar de quedarse colgada. Limpieza interna del código sin cambios visibles.

## 1.3.1 · pedidos al POS prendidos

**Para el equipo**

- Se prende `POLOTAB_ORDERS`: desde esta versión los pedidos pagados entran solos a PoloTab (ver 1.3.0). Los
  pedidos pagados que ya estaban por entregar también se mandan. No los vuelvas a capturar en el POS.

## 1.3.0 · pedidos pagados al POS

**Para el equipo**

- Con `POLOTAB_ORDERS = "on"` (viene apagado), cada pedido pagado entra solo a PoloTab: como borrador al
  confirmarse el pago y en la vista de entregas del POS a las 7:00 del día de la entrega. Lleva «Frio», «Tolva»,
  la nota de cold brew, el descuento de mayoreo y el anticipo ya cobrado, y el total cuadra al centavo.
- Lo que hace el barista en el POS se refleja en la tienda: listo, saldo cobrado y entregado. Cancelar en la
  tienda borra o anula el pedido en el POS.
- Telegram avisa si un pedido no pudo entrar, si lo anularon en el POS o si un pago del admin falta en el POS.
- «Estado de la configuración» muestra **Pedidos al POS**.

**Para clientes**

- El correo de «tu pedido está listo» sale cuando la barra lo marca listo en el POS.

## 1.2.0 · precios desde PoloTab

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

## 1.1.0 · preparaciones aparte del inventario

**Para el equipo (app del equipo, versión 45)**

- El conteo de **inventario** y el de **preparaciones** van por separado. El inventario sigue siendo el conteo
  semanal completo por área; ya no incluye preparaciones, así que contarlo completo quita el aviso de
  «Conteo semanal pendiente» sin tener que contar también las preparaciones.
- Las **preparaciones** se anotan sueltas, cuando alguien hace o revisa una: no hay casillas obligatorias,
  se pueden guardar varias veces por semana y no cuentan para el aviso del conteo semanal. Cada preparación
  muestra cuándo se contó por última vez y quién.
- Compras usa el conteo más reciente de cada preparación, sin importar en qué área se anotó.
- En «Equipo» y en la actividad se distinguen los conteos de preparaciones.
- Temporada: salen las preparaciones de otoño y entran las de invierno (jarabe de mantequilla avellanada,
  concentrado y cold foam de elote, espuma de manchego y mermelada de guayaba) en la copia de la página.
  La lista en vivo viene de la pestaña «Preparaciones» de la hoja del catálogo y se cambia ahí.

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
