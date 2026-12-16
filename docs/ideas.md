# Ideas para las apps · con y sin PoloTab

Lluvia de ideas de producto para la app del equipo (raíz) y la tienda de mayoreo (`apps/`), apoyadas en lo que
ya tenemos (recetas, costos del Excel, conteos, horarios, cierre de turno, pedidos) y en lo que abre la API de
PoloTab (ventas, caja, checadas, agotados, avisos al POS). Nada de esto está decidido; sirve para escoger.
Detalle técnico de PoloTab: [polotab/plan.md](polotab/plan.md).

## 1. ¿Migramos el inventario a PoloTab para usar su calculadora de costo de venta (COGS)?

**Hoy no conviene, y por API no se puede.** La API de inventario de PoloTab es casi solo de lectura:

| Lo que necesitaría la migración | ¿Lo permite la API? |
|---|---|
| Crear insumos con su costo | No. Solo se listan; el insumo ni siquiera trae un campo de costo. |
| Crear recetas y ligarlas a los productos del menú | No. Solo se leen las recetas de las preparaciones. |
| Cargar conteos, compras o ajustes de existencia | No. |
| Registrar una producción (sube una preparación y descuenta sus insumos) | Sí, es lo único que se puede escribir. |

Migrar sería capturar todo a mano en Backoffice, pagar el add-on de Inventario y **perder lo que ya funciona en
nuestra app**: precios que se leen solos del Excel de Finanzas, conteo sin señal, el buzón, Compras y la
bitácora. Además, el conteo tendría que hacerse en la app de PoloTab, porque no hay forma de mandarle los
nuestros.

**Lo que sí podemos hacer: calcular el costo de venta en nuestra app**, con PoloTab solo como fuente de ventas.
Tenemos todo lo demás y queda mejor que el de PoloTab, porque los costos vienen del Excel de Finanzas.

- **Costo teórico** = lo vendido en PoloTab × costo de la receta de cada bebida (ya lo calcula el Recetario).
- **Costo real** = inventario inicial + compras − inventario final, valuado con los precios del Excel.
- **Diferencia = merma** (se tiró, se sirvió de más o no se registró), por insumo y por semana.

Falta poco: ligar cada producto de PoloTab con su receta (una pantalla de equivalencias) y registrar lo que
llega de cada compra (“Recibir compra” en Inventario). El conteo semanal ya existe.

Vale la pena preguntarle a PoloTab si viene API para escribir insumos, recetas y existencias, o importación por
CSV en Backoffice. Si llega, se vuelve a evaluar.

## 2. Ideas, de un vistazo

Esfuerzo: **S** = días, **M** = 1–2 semanas, **L** = más. Valor: ★ a ★★★.

| # | Idea | Para | ¿PoloTab? | Esfuerzo | Valor |
|---|---|---|---|---|---|
| 1 | Costo de venta y merma por semana | Dueño, gerentes | Ventas | M | ★★★ |
| 2 | Ingeniería de menú: popularidad × margen | Dueño | Ventas | S (después del 1) | ★★★ |
| 3 | Pronóstico de qué preparar mañana (cold brew, jarabes) | Barra | Ventas | M | ★★★ |
| 4 | Encuesta para el grupo que arma el pedido | Clientes | No | M | ★★★ |
| 5 | Horarios según la demanda real por hora | Gerentes | Ventas, checadas | M | ★★ |
| 6 | Pulso del día en Inicio | Gerentes | Ventas | S | ★★ |
| 7 | Cierre de turno que se llena solo | Barra, gerentes | Caja, ventas | S | ★★ |
| 8 | Reporte del lunes por Telegram | Dueño | Ventas | S | ★★ |
| 9 | Temporada conectada: ventas, cierre y pausa en el POS | Gerentes | Ventas, agotados | S | ★★ |
| 10 | Proteger la hora pico al apartar entregas de mayoreo | Barra, clientes | Ventas | S | ★★ |
| 11 | “Pedir lo mismo otra vez” | Clientes | No | S | ★★ |
| 12 | “De las más pedidas en la barra” (dato real) | Clientes | Ventas | S | ★ |
| 13 | QR de mayoreo en la barra y en el ticket | Ventas | No | S | ★ |

## 3. Las grandes apuestas

### 1 · Costo de venta y merma
Ver la sección 1. Lo que ve el dueño cada semana: costo de venta como % de la venta (teórico y real), los 5
insumos con más merma en pesos y la tendencia contra semanas anteriores. Ejemplo: “La leche de avena tuvo
$640 de diferencia esta semana: se vendieron 210 bebidas con avena, que suman 31 L según receta, pero se
usaron 38 L”. Eso dice dónde mirar (porción, desperdicio, conteo mal hecho) sin acusar a nadie.

### 2 · Ingeniería de menú
Con ventas (PoloTab) y margen por bebida (Recetario), cada bebida cae en un cuadrante:

| | Margen alto | Margen bajo |
|---|---|---|
| **Se vende mucho** | Estrella: cuidarla | Caballo de batalla: revisar precio o receta |
| **Se vende poco** | Enigma: promoverla, cambiarle el nombre o el lugar en el menú | Perro: quitarla o rediseñarla |

Encima, un aviso cuando sube un insumo en el Excel y una bebida baja del margen objetivo: “El Matcha Latte bajó
a 58 % de margen por el precio del matcha; a $X vuelve al 65 %”.

### 3 · Pronóstico de qué preparar
El cold brew necesita de 12 a 24 h de reposo y el menú de mayoreo es casi todo cold brew. «Por preparar» puede
sugerir cuántos litros poner hoy: **venta típica de ese día de la semana** (promedio de las últimas 4 semanas en
PoloTab) **+ los pedidos de mayoreo confirmados para mañana** (nuestra API) **+ un margen** que el gerente ajusta.
Lo mismo con jarabes y concentrados. Así no sobra producto que se tira ni falta a media mañana.

### 4 · Encuesta para el grupo
Ya lo dice el contexto: quien organiza “junta gustos de un grupo (‘¿quién quiere avena?’)”. Que pueda
compartir una liga por WhatsApp; cada persona escoge su bebida, leche y jarabe sin crear cuenta, y el
organizador ve el conteo en vivo y lo pasa al carrito con un toque. El precio total y el descuento se ven desde
el principio. No necesita PoloTab y ataca la parte más tediosa del pedido grande.

### 5 · Horarios según la demanda
Mapa de calor de ventas por hora y día de la semana, encima de la cobertura que ya calcula Horarios: “Martes de 8
a 10: 40 bebidas con 1 barista. Jueves de 15 a 17: 8 bebidas con 2”. Con las checadas de PoloTab sale también el
costo de personal como % de la venta de cada día. Son metas de equipo, **no un ranking de baristas**.

## 4. Mejoras rápidas

- **6 · Pulso del día:** en Inicio, para gerentes: venta de hoy contra el mismo día de la semana pasada, bebida
  más vendida y hora pico.
- **7 · Cierre de turno que se llena solo:** la tarea “Corte de caja: cierre de polotab” se marca sola cuando
  PoloTab registra el corte; el cierre muestra la venta del turno y cuántas cortesías y anulaciones hubo, sin
  que nadie lo tenga que capturar.
- **8 · Reporte del lunes:** un mensaje de Telegram al dueño con venta de la semana, costo de venta, merma
  principal, pedidos de mayoreo y la bebida que más subió o bajó.
- **9 · Temporada conectada:** la bebida de temporada que se da de alta en la app muestra su curva de ventas
  para decidir si se extiende. Al pasar su fecha de fin, se pausa sola en el POS. La “primera compra” se estima
  con lo que vendió la temporada anterior.
- **10 · Proteger la hora pico:** el código de capacidad ya existe (`capacity: null`). Con las ventas por hora se
  pueden cerrar horarios de entrega de mayoreo cuando la barra suele estar a tope, diciendo la razón real (“a esa
  hora la barra está llena”), como pide la postura ética.
- **11 · Pedir lo mismo otra vez:** en el correo de “entregado” y en la página del pedido, un botón que arma el
  mismo carrito. Sin recordatorios insistentes ni suscripciones.
- **12 · De las más pedidas:** una etiqueta en las 2 o 3 bebidas que más se venden en la barra, con dato real de
  PoloTab. Es prueba social honesta, no escasez inventada.
- **13 · QR de mayoreo:** en la barra y en el ticket, “¿Junta o posada? Pide para tu grupo”, con `?origen=barra`
  para medir cuántos pedidos llegan por ahí.

## 5. Por dónde empezaría

1. **Que entren las ventas de PoloTab** (webhook de pedidos + equivalencias producto ↔ receta). Es la base de
   las ideas 1, 2, 3, 5, 6, 8, 9, 10 y 12.
2. **Costo de venta y merma (1) e ingeniería de menú (2):** responden la pregunta del costo de venta sin migrar
   nada y sin add-on.
3. **Pronóstico de qué preparar (3):** ahorro directo en producto.
4. En paralelo, sin depender de PoloTab: **encuesta para el grupo (4)** y **pedir lo mismo otra vez (11)** en la
   tienda.
