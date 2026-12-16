# PoloTab · qué nos sirve de su API y en qué orden

Análisis de producto de la API pública de PoloTab (nuestro POS) frente a lo que ya tenemos: la tienda de
pedidos de mayoreo (`apps/`, `packages/`) y la app del equipo (raíz). Documento vivo; lo marcado
**[VERIFICAR]** está en la documentación pero hay que comprobarlo en la cuenta de prueba antes de construir.

Fuentes (leídas el 16 dic. 2026): guías y referencia de <https://developer.polotab.com>
(spec: `https://developer.polotab.com/openapi/openapi.yaml`, versión 1.0.0).

## 1. En corto

- **Sí: un pedido de mayoreo pagado puede entrar a PoloTab como pedido real.** `POST /orders/v1/orders` acepta
  pedidos para llevar (`takeout`) con hora estimada de recolección (`estimatedPickupAt`), nuestro código como
  referencia externa (`externalOrderReference`), notas, descuentos y el anticipo ya cobrado como pago. El
  barista lo ve en la vista de entregas del POS, cobra el saldo en caja y lo marca entregado; PoloTab nos avisa
  por webhook y nuestro pedido se actualiza solo.
- PoloTab también tiene un **módulo B2B** (clientes empresa con datos fiscales, precios por cliente y pedidos tipo
  `b2b`, con add-on de pago). **Descartado:** los clientes casi no piden factura (decisión del dueño, dic. 2026).
- **Segunda sorpresa: el inventario de PoloTab ya está en producción** (nov. 2026, add-on de pago). No lo
  necesitamos porque el inventario vive en nuestra app, pero sí nos sirven las **ventas de PoloTab** para calcular
  el consumo teórico y la merma contra nuestros conteos.
- Lo demás que vale la pena: mandar **avisos a las pantallas del POS**, cruzar **agotados**, leer el **corte de
  caja** y la **asistencia** (checadas).

## 2. Mapa de la API y si nos sirve

| Módulo | Endpoints | ¿Nos sirve? | Para qué |
|---|---|---|---|
| Autenticación | `POST /auth/v1/restaurants/token` | Sí | Llave → token por sucursal (30 días con llave de cuenta, 7 con llave de app). |
| Pedidos | `GET/POST /orders/v1/orders`, `GET/DELETE …/{id}`, `…/publish`, `…/finalize`, `…/void` | **Sí, prioridad 1** | Meter el mayoreo al POS y leer ventas. |
| Webhooks de pedidos | `orders.created`, `orders.updated` | **Sí** | Reflejar “listo” y “entregado” en nuestro pedido; leer ventas sin consultar cada rato. |
| Menú (lectura) | `GET /menus/v1/channels`, `…/channels/{id}/menus`, `items`, `taxes`, `modifier_groups`, `size_groups` | Sí | Obtener los IDs de producto, precio, impuesto y modificadores para armar el pedido; precios de mostrador para el margen. |
| Menú (escritura) | crear/editar items, menús, grupos | No por ahora | Riesgo de pisar el menú de mostrador. Nuestro `menu.json` sigue mandando en la web. |
| Disponibilidad | `GET/POST/PUT/DELETE /menus/v1/unavailable_entities` + webhooks | Sí, P2 | Cruzar agotados entre la app del equipo y el POS. |
| Avisos al POS | `POST /notifications/v1/notifications` | **Sí, barato** | Aviso con sonido en las terminales: pedido de mayoreo nuevo, producción del día. |
| B2B | `/b2b/v1/customers`, `prices`, `default_prices`, `items` + webhook | No | Clientes empresa con datos fiscales y factura. Requiere add-on; los clientes casi no piden factura. |
| Inventario | `/inventory/v1/preparations`, `…/productions`, `ingredients` | No | Ya tenemos inventario propio. Requiere add-on y duplicaría el trabajo. |
| Caja | `GET /cashregister/v1/operations` (+ reportes) + webhooks | Sí, P2 | Saber si se hizo el corte y con cuánto; ligarlo al cierre de turno. |
| Personal y checadas | `/labor/v1/employees`, `employee_clock_events` + webhooks | Tal vez, P2 | Horas reales vs. horario; base para nómina. |
| Terminales / sockets | `GET /restaurants/v1/terminals`, `/socket/v1/clients` | Poco | Diagnóstico (qué terminal está conectada). |
| Lealtad | objeto `loyalty` en el pedido | No por ahora | Solo si algún día hacemos programa de lealtad. |
| Ubicaciones virtuales | `/virtual_locations/v1/…` | No | Pensado para marcas virtuales o *ghost kitchens*. |
| Admin embebido | iframe en Backoffice | No | Requiere app publicada; nuestro admin ya existe. |

## 3. Caso principal: pedido de mayoreo → PoloTab

### 3.1 Por qué vale la pena

Hoy un pedido pagado vive solo en nuestra app, en Telegram y en el calendario. En PoloTab no existe, así que:

- el barista cobra el saldo “a mano” (o como venta suelta) y el corte de caja no cuadra con el pedido;
- Finanzas no ve el mayoreo en los reportes del POS;
- el barista tiene que mirar dos lugares el día de la entrega.

Con la integración, el pedido aparece en la misma pantalla donde ya trabajan, con la hora y las bebidas, y el
saldo se cobra en el POS ligado a ese pedido.

### 3.2 Flujo propuesto

```
Cliente paga (MP o transferencia revisada)
        │  nuestro pedido pasa a `confirmed`
        ▼
Worker crea el pedido en PoloTab como BORRADOR (`draft`), con el anticipo como pago
        │  (no lo ve cocina todavía)
        ▼
Cron, a la apertura del día en que se prepara (el de la entrega; el anterior si son más de 24) → `publish` con `status: "in_progress"`
        │  aparece en la vista de entregas del POS (y aviso push a las terminales)
        ▼
Barista prepara → marca listo (`waiting_for_pickup`) → cobra saldo en caja → entregado (`completed`)
        │  webhook `orders.updated`
        ▼
Worker consulta el pedido en PoloTab y refleja: listo → `ready`; pagos nuevos → `paid_cents` (sale el recibo);
completado y liquidado → `completed`
```

¿Por qué borrador y publicar el mismo día? Un pedido de 30 bebidas para dentro de una semana no debe estorbar
desde hoy en la cola de entregas del POS. **[VERIFICAR]** cómo muestra el POS un pedido publicado con
`estimatedPickupAt` en días futuros; si lo acomoda bien, se puede publicar de una vez con `needs_approval`.

### 3.3 Cómo se traduce cada campo

| Nuestro pedido (D1 `orders`) | Pedido en PoloTab | Nota |
|---|---|---|
| (nuevo) | `id` | UUID v4 que generamos una sola vez y guardamos. Reintentar con el mismo id nunca duplica. |
| `code` | `externalOrderReference` y `metadata.cuadrochicoCode` | Para conciliar. |
| — | `type: "takeout"` (o `"b2b"` con add-on) | `pickup` no existe en su API. |
| `customer_name` | `customerName` | |
| `customer_phone`, `notes` | `notes` | “Mayoreo · 81… · notas del cliente”. |
| `slot_date` + `slot_time` (Monterrey) | `estimatedPickupAt` (UTC) | |
| — | `customerCount: 1` | Obligatorio, no negativo. |
| `order_items` (bebida, leche, jarabe, cantidad) | `orderItems[]` con `itemId`, `menuId`, `priceId`, `taxId`, `quantity`, `orderItemModifiers[]` | Requiere una tabla de equivalencias (3.4). |
| Descuento por volumen (5/10/15 %) | `discounts[]` a nivel pedido | Ver 3.5: preferimos monto fijo para cuadrar al centavo. |
| `paid_cents` + `payment_method` | `payments[]` con `status: "completed"` | Transferencia → `"bank_transfer"`. Mercado Pago → `"other"` con `paymentAuthCode` = id de MP (o `"app"` si operamos con llave de app). Ver 3.9. |
| Saldo pendiente | sin pago | El barista lo cobra en el POS. Nos llega por webhook. |

Ojo con las unidades: PoloTab maneja **pesos con decimales** (`totalAmount: 65`) y nosotros **centavos enteros**.
La conversión va en una sola función de `core`.

### 3.4 Equivalencias de menú

**Decidido (dueño, dic. 2026): los precios salen de PoloTab.** `menu.json` sigue diciendo qué se vende en
mayoreo (bebidas, opciones, categorías, temporada, fotos y textos); el **precio** de cada bebida, variante y
jarabe se lee de PoloTab. El descuento por volumen, el mínimo y la anticipación siguen en `settings.json`.

- El Worker lee el menú del canal de PoloTab cada 15 minutos (y al llegar un webhook `prices.*` o `items.*`) y
  guarda en D1 la **última versión buena**, igual que las pestañas del catálogo del equipo.
- `/api/catalog` y la cotización del servidor usan ese menú: la web y el servidor siempre cotizan con el mismo
  precio, así que la regla de cero discrepancias se mantiene.
- Un pedido ya hecho conserva su precio (`quote_json`); un cambio en PoloTab solo afecta carritos nuevos.
- Si PoloTab no responde, se usa la última versión buena. Si una bebida no aparece en PoloTab o llega con precio
  0, se queda la anterior y se avisa por Telegram. Si nunca se ha leído, se usa el precio de `menu.json`.
- La función que aplica los precios es pura (`core`) y lleva pruebas.

**Revisión del catálogo real (16 dic. 2026, canal POS):** las 8 bebidas existen con el mismo nombre y precio que
la tienda, y las leches y jarabes también cuadran. Diferencias:

- **Jarabe de plátano:** no existía en PoloTab; el dueño lo dio de alta como «Banana» ($5) y ya está en el mapa.
- «Moka» en la tienda es «Mocha» en PoloTab (solo cambia el nombre).
- En el POS, el Cinnamon Banana Latte, el Matcha Latte y el Chai Latte piden **Frío/Caliente** y el Cinnamon
  Banana Latte también **Grano**. La tienda no lo pregunta: el pedido manda siempre «Frio» y «Tolva»
  (`requiredDefaults` en el mapa).
- Los modificadores sí se pueden pausar como agotados (hoy «Jarabe Simple» está pausado), lo que resuelve el
  [VERIFICAR] de la sección 4.
- Todos los precios llevan el impuesto «IVA Incluido».

Para eso agregamos
`packages/core/data/polotab-map.json` que traduce cada bebida, leche y jarabe a sus IDs en PoloTab
(item, menú, precio, impuesto, grupo de modificadores). Si en PoloTab se borra un producto que usamos, avisa por
Telegram.

**Decidido (dueño, dic. 2026): se usan los productos de mostrador.** Las bebidas de mayoreo ya existen en
PoloTab con el mismo precio que en mostrador; lo único distinto es el descuento por volumen, que va como
descuento del pedido (3.5). No hacen falta productos, menú ni canal aparte.

Consecuencia: la tabla de equivalencias es solo de IDs (producto, menú, precio, impuesto y modificadores de
leche y jarabe). Como el precio se lee de PoloTab, ya no hay dos precios que mantener iguales.

### 3.5 Cuadrar el precio (regla: cero discrepancias)

Nuestro servidor sigue siendo la única fuente del precio. Al mandar el pedido:

1. Se arman las líneas con los precios de PoloTab.
2. Se agrega **un descuento fijo** = (suma de líneas en PoloTab) − (nuestro `total_cents`), con descripción
   “Descuento mayoreo 10 %”.
3. Se compara el total que regresa PoloTab con el nuestro. Si no cuadra, no se publica y se avisa al equipo.

### 3.6 Cancelaciones y reembolsos

| Pasa en | Qué hacemos en PoloTab |
|---|---|
| Nuestra app, pedido aún en borrador | `DELETE /orders/v1/orders/{id}` |
| Nuestra app, ya publicado | `POST …/void` con `voidReason`. PoloTab marca los pagos como reembolsados (coincide con nuestra regla de devolver todo). |
| Admin cancela **sin** reembolso | Igual se anula, pero el pago quedaría como “reembolsado” en PoloTab. **[VERIFICAR]** cómo dejarlo correcto en reportes. |
| Alguien anula en el POS | No cancelamos solos: aviso a Telegram para que un gerente decida (puede haber dinero de por medio). |

Registrar un reembolso en PoloTab **no** devuelve dinero; eso lo sigue haciendo nuestra integración con
Mercado Pago o el equipo a mano.

### 3.7 Reglas técnicas que no se negocian

> Así quedó en 1.3.0: los ids de líneas, pago y descuento salen del id del pedido en PoloTab (`derivedUuid`), así
> que reintentar manda siempre los mismos. Antes de reenviar un borrador se lee el pedido: si ya estaba
> publicado, no se toca. Primera prueba real (1.3.2): en un borrador PoloTab no suma las líneas `in_cart` pero sí
> resta el descuento, así que su `totalAmount` sale negativo (pedido de $427 → −$23). Por eso el total se compara
> después de publicar, cuando ya cuentan las líneas, y si no cuadra Telegram avisa una vez. Sigue pendiente: cómo
> se ve el borrador en el POS y que PoloTab acepte los pagos `bank_transfer` y `other`.

- **Nunca bloquear al cliente por PoloTab.** Si PoloTab falla, el pedido sigue confirmado en nuestra app; una
  cola en D1 (`polotab_sync`: id de PoloTab, ids de líneas y pagos, último intento, último error) reintenta
  desde el cron y avisa si a 24 h de la entrega sigue sin entrar.
- **El upsert reemplaza el pedido completo.** Antes de actualizar, hay que leer el pedido de PoloTab y conservar
  lo que hizo el barista (pagos, cambios). Si mandamos un carrito viejo, borramos su trabajo. Por eso, después
  de publicar, **el POS manda** y nosotros solo reflejamos.
- **Webhooks:** URL `https://cuadrochico-pedidos.cuadrochico-api.workers.dev/api/webhooks/polotab`. Backoffice
  pide un «secreto del webhook», pero la documentación no dice cómo lo usa (encabezado o firma). **[VERIFICAR]**
  con la primera entrega real. Se guarda como secreto del Worker `POLOTAB_WEBHOOK_SECRET`. De todos modos, del
  webhook solo usamos el id: siempre volvemos a pedir el dato a la API antes de cambiar algo. Se deduplica por el
  `id` del evento.
- Llave y restaurante en secretos (`POLOTAB_API_KEY`, `POLOTAB_RESTAURANT_ID`), nunca en el repo. El token se
  guarda y se renueva antes de vencer.
- La traducción pedido → PoloTab es una función pura en `packages/core/src/polotab.ts`, con pruebas. Las
  llamadas HTTP viven en `apps/api/src/polotab.ts`.

### 3.8 Llave de cuenta o llave de app

| | Llave de cuenta (Backoffice → Ajustes → API) | Llave de app (consola de desarrollador) |
|---|---|---|
| Alta | Un gerente la crea y elige la sucursal | Hay que crear la app y coordinar con soporte de PoloTab para usarla en el restaurante real (piloto) |
| Token | 30 días | 7 días |
| Pagos con `paymentMethod: "app"` | Su guía lo pide con llave de app | Sí; el reporte los atribuye a la app |
| Cuenta de prueba gratis | No | **Sí:** 2 cadenas y 3 restaurantes de prueba, sin pagos reales |

Recomendación: **probar con la app** (por la cuenta de prueba) y **operar con llave de cuenta**. Como el
contador solo revisa los ingresos de la cuenta, no hace falta que PoloTab atribuya los pagos a una app.

### 3.9 Pagos en PoloTab (decidido, dic. 2026)

El contador solo revisa lo que entra a la cuenta del banco, así que el pago en PoloTab sirve para que el POS
sepa **cuánto falta por cobrar**, no para contabilidad.

- Transferencia → `bank_transfer`.
- Mercado Pago → `other` con el id del pago de MP en `paymentAuthCode`. Si en Backoffice se da de alta
  “Mercado Pago” como forma de pago, **[VERIFICAR]** si la API la puede usar: el catálogo de la API es fijo
  (`cash`, `card`, `courtesy`, `gift_card`, `loyalty`, `bank_transfer`, `delivery_platform`, `app`, `other`).
  No usar `card`, para no mezclarlo con la terminal de tarjetas.
- El saldo se cobra en el POS con la forma de pago que use el cliente ese día.

## 4. Otras oportunidades, por prioridad

### P1 · Avisos en las pantallas del POS
`POST /notifications/v1/notifications` manda un aviso con título, mensaje, sonido y opción de “importante” a
todas las terminales o a una. Usos: “Nuevo pedido de mayoreo · 30 bebidas · vie 9:00”, y la mañana de la
entrega, “Hoy: 2 pedidos de mayoreo, 48 bebidas”. Complementa a Telegram para quien está en la barra. Es una
sola llamada: lo más barato de toda la lista.

### P1 · Ventas de PoloTab → inventario teórico y margen en la app del equipo
La app del equipo ya tiene recetas (`team_recipes`), costos y conteos (`team_stock`). Lo que le falta es **qué se
vendió**. Con los webhooks de pedidos (o leyendo los pedidos del día) se calcula:

- **Consumo teórico** = ventas × receta → comparado con el conteo real = **merma** por insumo.
- **Compras** sugeridas con la velocidad de venta real, no solo con el mínimo.
- **Margen por bebida**: precio de PoloTab (`/menus/v1/items`) contra el costo de receta que ya calculamos.

Ojo: la lista de pedidos no trae las líneas; hay que pedir cada pedido o guardar lo que llega por webhook.
También hace falta una equivalencia producto de PoloTab ↔ receta nuestra, editable en la app.

### P2 · Agotados en ambos sentidos
Cuando alguien marca agotado en la app del equipo un producto que también se vende en el POS (p. ej., un pan),
se pausa en PoloTab (`unavailable_entities`, hasta una hora o indefinido). Si lo pausan en el POS, llega por
webhook a la app del equipo. Limitación: solo pausa **productos o tamaños**; **[VERIFICAR]** si sirve para
modificadores como “leche de avena”.

### P2 · Corte de caja ligado al cierre de turno
El cierre de turno ya tiene la tarea “Corte de caja: cierre de polotab”. Con el webhook
`cash_register_operations.*` la app puede marcarla sola, mostrar al gerente el monto y el reporte del corte, y
avisar si un día no hubo corte.

### P2 · Asistencia con las checadas del POS
`employee_clock_events` da entradas y salidas reales por empleado. Sirve para comparar con el horario del
equipo y sacar horas para nómina. Requiere ligar empleados de PoloTab con `usuarios.js`.

## 5. Lo que descartamos (por ahora)

- **Inventario de PoloTab (y migrar el nuestro para usar su costo de venta):** su API no permite crear insumos,
  costos, recetas ni existencias, así que la migración sería a mano; además cuesta un add-on. El costo de venta
  lo calculamos en nuestra app con las ventas de PoloTab: ver [../ideas.md](../ideas.md).
- **Escribir el menú en PoloTab desde `menu.json`:** los productos son por cadena; un error movería el menú de
  mostrador.
- **Módulo B2B y factura:** los clientes casi no piden factura (dueño, dic. 2026) y cuesta un add-on. Si cambia,
  permite clientes con RFC, régimen y uso de CFDI, precios por cliente y pedidos tipo `b2b`.
- **Ubicaciones virtuales, admin embebido, lealtad:** no resuelven un problema que tengamos hoy.

## 6. Decisiones del dueño (dic. 2026) y lo que falta

| Pregunta | Respuesta |
|---|---|
| ¿Las bebidas de mayoreo existen en PoloTab y con qué precio? | Sí, con el mismo precio de mostrador; solo cambia el descuento (3.4). |
| ¿Cómo quiere el contador ver los anticipos? | Solo revisa los ingresos de la cuenta; no hay requisito. Pagos como transferencia u “otro” (3.9). |
| ¿Piden factura? | Casi nunca: se descarta B2B (sección 5). |
| ¿Hay llave de API? | Sí, el dueño ya tiene las llaves. |

Falta:

1. **ID del restaurante** y qué tipo de llave es (de cuenta o de app). La llave nunca va en el repo ni en el chat:
   va en los secretos del Worker (`wrangler secret put`).
2. Regla de operación: el barista **no** vuelve a capturar en el POS un pedido de mayoreo que ya entró solo
   (evita ventas dobles).

## 7. Plan por etapas

| Etapa | Qué | Listo cuando |
|---|---|---|
| 0 · Probar (1–2 días) | Crear app en la consola, cuenta de prueba, copiar 2–3 bebidas del menú. Probar borrador → publicar, `estimatedPickupAt` en el POS, anticipo + cobro de saldo, anular y webhooks. En el restaurante real, solo **lectura** del catálogo para armar `polotab-map.json` y confirmar que los precios coinciden con `menu.json`. | Se resolvieron los [VERIFICAR]. |
| 1 · Mayoreo → POS | **Construido en 1.3.0** (falta probarlo con un pedido real): `buildPolotabOrder` y pruebas en `core`, `apps/api/src/polotabOrders.ts`, tabla `polotab_orders`, publicación desde el cron, webhook y cron que reflejan estados y pagos, aviso de discrepancias. Interruptor: `POLOTAB_ORDERS` en `wrangler.jsonc` (activación en `docs/pedidos/operacion.md`, paso 7). | Un pedido real de mayoreo se cobró y entregó desde el POS y cuadró al centavo. |
| 2 · Avisos y caja | Avisos push al POS; corte de caja en el cierre de turno. | — |
| 3 · Ventas → inventario | Equivalencias producto ↔ receta, consumo teórico, merma y margen en la app del equipo. | — |

## 8. Huecos y riesgos de la API

- Webhooks sin firma documentada (cubierto en 3.7).
- Upsert de pedido = reemplazo completo (cubierto en 3.7).
- Límite de peticiones documentado solo para inventario (500 por 10 min); el volumen de mayoreo es mínimo.
- En inventario, un token vencido regresa **500** en vez de 401 (comportamiento conocido); conviene tratar
  igual cualquier respuesta `auth: false`.
- La descripción general de la spec dice que inventario y pagos vienen “pronto”, pero la guía de inventario dice
  que está en producción desde nov. 2026: la documentación se mueve, hay que volver a revisarla antes de cada
  etapa.
