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
- **Sorpresa útil: PoloTab tiene un módulo B2B** (clientes empresa con RFC, régimen fiscal y uso de CFDI, precios
  por cliente y pedidos tipo `b2b`). Es justo el perfil de las posadas de oficina. Requiere el add-on
  `b2b_sales` (costo desconocido). Sirve si queremos **facturar** desde PoloTab.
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
| B2B | `/b2b/v1/customers`, `prices`, `default_prices`, `items` + webhook | Tal vez, P3 | Clientes empresa con datos fiscales, precios de mayoreo propios, factura. Requiere add-on. |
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
Cron, la mañana del día de entrega → `publish` con `status: "in_progress"`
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
| `paid_cents` + `payment_method` | `payments[]` con `status: "completed"` | MP → `paymentMethod: "app"` (con llave de app) u `"other"`; transferencia → `"bank_transfer"`. `paymentAuthCode` = id de MP. |
| Saldo pendiente | sin pago | El barista lo cobra en el POS. Nos llega por webhook. |

Ojo con las unidades: PoloTab maneja **pesos con decimales** (`totalAmount: 65`) y nosotros **centavos enteros**.
La conversión va en una sola función de `core`.

### 3.4 Equivalencias de menú

Nuestro `menu.json` sigue siendo la fuente del menú y del precio de la web. Agregamos
`packages/core/data/polotab-map.json` que traduce cada bebida, leche y jarabe a sus IDs en PoloTab
(item, menú, precio, impuesto, grupo de modificadores). Un chequeo diario (y los webhooks `items.*` y `prices.*`)
avisa por Telegram si en PoloTab se borró un producto o cambió un precio que usamos.

Decisión pendiente: **¿con qué productos de PoloTab se registra el mayoreo?** (sección 6, pregunta 1)

- **A. Productos de mostrador + descuento que cuadra.** Lo más rápido; los reportes por producto quedan bien.
- **B. Productos o menú “Mayoreo” propios** (canal o menú aparte con los precios de `menu.json`). Más limpio para
  separar ventas de mayoreo en reportes.
- **C. Módulo B2B** (`type: "b2b"`, precios B2B, cliente con RFC). Lo más completo, con factura; cuesta el add-on.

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

- **Nunca bloquear al cliente por PoloTab.** Si PoloTab falla, el pedido sigue confirmado en nuestra app; una
  cola en D1 (`polotab_sync`: id de PoloTab, ids de líneas y pagos, último intento, último error) reintenta
  desde el cron y avisa si a 24 h de la entrega sigue sin entrar.
- **El upsert reemplaza el pedido completo.** Antes de actualizar, hay que leer el pedido de PoloTab y conservar
  lo que hizo el barista (pagos, cambios). Si mandamos un carrito viejo, borramos su trabajo. Por eso, después
  de publicar, **el POS manda** y nosotros solo reflejamos.
- **Los webhooks no vienen firmados** (la documentación no menciona firma). La URL lleva un secreto y, además, del
  webhook solo usamos el id: siempre volvemos a pedir el pedido a la API antes de cambiar algo. Se deduplica por
  el `id` del evento.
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

Recomendación: **probar con la app** (por la cuenta de prueba) y **operar con llave de cuenta**, salvo que
queramos que los pagos de Mercado Pago aparezcan como “app” en los reportes.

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

### P3 · Clientes empresa y factura (módulo B2B)
Las posadas de oficina suelen pedir factura. Con el add-on `b2b_sales`: el checkout pregunta “¿Necesitas
factura?”, creamos o reutilizamos el cliente B2B con RFC, régimen y uso de CFDI, y el pedido entra como `b2b`.
Además permite precios por cliente (clientes recurrentes). Primero hay que confirmar costo y si PoloTab timbra
la factura de estos pedidos.

## 5. Lo que descartamos (por ahora)

- **Inventario de PoloTab:** duplicaría lo que ya hace nuestra app y cuesta un add-on.
- **Escribir el menú en PoloTab desde `menu.json`:** los productos son por cadena; un error movería el menú de
  mostrador.
- **Ubicaciones virtuales, admin embebido, lealtad:** no resuelven un problema que tengamos hoy.

## 6. Preguntas para el dueño

1. ¿Las bebidas de mayoreo existen como productos en PoloTab? ¿Con el mismo precio que en mostrador?
   (Define la opción A, B o C de 3.4.)
2. ¿Queremos el mayoreo dentro de los reportes y el corte de PoloTab? ¿Cómo quiere el contador ver el anticipo
   cobrado por Mercado Pago días antes de la entrega?
3. ¿Los clientes empresa piden factura? ¿Cuánto cuesta el add-on B2B?
4. ¿Quién en Backoffice puede crear la llave de API? ¿Cuál es el ID del restaurante?
5. Regla de operación: el barista **no** vuelve a capturar en el POS un pedido de mayoreo que ya entró solo
   (evita ventas dobles).

## 7. Plan por etapas

| Etapa | Qué | Listo cuando |
|---|---|---|
| 0 · Probar (1–2 días) | Crear app en la consola, cuenta de prueba, copiar 2–3 bebidas del menú. Probar borrador → publicar, `estimatedPickupAt` en el POS, anticipo + cobro de saldo, anular y webhooks. En el restaurante real, solo **lectura** del catálogo para armar `polotab-map.json`. | Se resolvieron los [VERIFICAR] y las preguntas 1, 2 y 4. |
| 1 · Mayoreo → POS | Función pura y pruebas en `core`, cliente en `apps/api`, tabla `polotab_sync`, cron de publicación, webhook que refleja estados y pagos, aviso de discrepancias. Interruptor en `settings.json` para apagarlo. | Un pedido real de mayoreo se cobró y entregó desde el POS y cuadró al centavo. |
| 2 · Avisos y caja | Avisos push al POS; corte de caja en el cierre de turno. | — |
| 3 · Ventas → inventario | Equivalencias producto ↔ receta, consumo teórico, merma y margen en la app del equipo. | — |
| 4 · B2B y factura | Solo si el dueño lo aprueba tras la pregunta 3. | — |

## 8. Huecos y riesgos de la API

- Webhooks sin firma documentada (cubierto en 3.7).
- Upsert de pedido = reemplazo completo (cubierto en 3.7).
- Límite de peticiones documentado solo para inventario (500 por 10 min); el volumen de mayoreo es mínimo.
- En inventario, un token vencido regresa **500** en vez de 401 (comportamiento conocido); conviene tratar
  igual cualquier respuesta `auth: false`.
- La descripción general de la spec dice que inventario y pagos vienen “pronto”, pero la guía de inventario dice
  que está en producción desde nov. 2026: la documentación se mueve, hay que volver a revisarla antes de cada
  etapa.
