# Precios desde los Excel de Finanzas

La app del equipo toma los precios de compra de los dos Excel del Drive de Cuadrochico:
**Finanzas CC (Sin Cocina)** y **Finanzas Cocina (Sin Cuadrochico)**. Cuando alguien cambia un precio en el
Excel, la app lo tiene en 15 minutos o menos. No hay que copiar nada a mano.

## Cómo funciona

- Cada Excel tiene una pestaña **App** con 5 columnas: `Insumo | Precio | Cantidad | Unidad | Proveedor`.
  Precio y Cantidad son fórmulas que apuntan a las celdas de siempre en *Costeo por producto*: ustedes siguen
  trabajando en sus pestañas de siempre y la pestaña App se actualiza sola.
- Esa pestaña se publica en la web como CSV (solo esa pestaña; el resto del Excel sigue privado).
- El servidor la lee cada 15 minutos. En la app, esos precios dicen **«del Excel»** y no se editan ahí.
- Si quitas un insumo de la pestaña App, en la app vuelve a ser editable y conserva su último precio.
- Si una fila no se puede leer (precio con `#REF!`, cantidad en 0, unidad rara), la app la lista en
  *Costos → Precios del Excel* con el número de fila y el motivo. Las demás filas sí se actualizan.
- Si un Excel no responde, no se cambia nada: mejor precios de hace 15 minutos que precios a medias.

Unidades válidas: `g`, `kg`, `ml`, `l`, `pza` (también entiende `gr`, `litros`, `pz`, etc.).
Los montos pueden venir como `$1,234.50` o como `$1.234,50` (configuración regional de España): la app
detecta cuál usa cada Excel viendo toda la columna.

Quedan fuera a propósito: Concentrado de Jamaica, Cinnamon Banana, Strawberry/Blueberry y Chocolate se
costean desde su receta en la app (con el precio de sus ingredientes). La comida de Finanzas CC
(filas 249–259) está repetida en Finanzas Cocina y se lee desde allá.

## Configuración (una sola vez)

1. **Crear la pestaña App** en cada Excel (botón **+** abajo a la izquierda) y nombrarla `App`.
2. **Pegar el contenido**: abre [`excel/finanzas-cc.tsv`](excel/finanzas-cc.tsv) o
   [`excel/finanzas-cocina.tsv`](excel/finanzas-cocina.tsv) (en GitHub, botón *Raw*), copia todo y pégalo
   en la celda A1 de la pestaña App del Excel que corresponde. Revisa que la columna Precio muestre números
   y no `#REF!`.
3. **Publicar la pestaña**: *Archivo → Compartir → Publicar en la web*. En *Vínculo*, elige la pestaña
   **App** y el formato **Valores separados por comas (.csv)**. Clic en *Publicar* y copia la liga.
4. **Darle las ligas al servidor**, desde `apps/api`, con las dos ligas separadas por un espacio:

   ```bash
   npx wrangler secret put EXCEL_PRICES_CSV_URL
   ```

5. **Probar**: en la app, *Costos → Precios del Excel* debe decir cuántos insumos leyó. Para no esperar al
   cron, un gerente puede forzar la lectura:

   ```bash
   curl -X POST -H "Authorization: Bearer <token de sesión de un gerente>" \
     https://cuadrochico-pedidos.cuadrochico-api.workers.dev/api/equipo/excel/sincronizar
   ```

## Agregar o quitar un insumo

- **Agregar**: una fila nueva en la pestaña App con el nombre tal como lo usan las recetas de la app
  (mayúsculas y acentos no importan) y fórmulas a sus celdas de precio y cantidad.
- **Quitar**: borra la fila. El insumo queda en la app con su último precio y ya se puede editar ahí.
- **Si insertas filas en *Costeo por producto***, Google ajusta las fórmulas solo. Si **borras** una fila
  a la que apuntaba la pestaña App, esa fila marcará `#REF!` y la app la reportará.
- Un mismo insumo no debe estar en los dos Excel: si pasa, se usa el de Finanzas CC (la primera liga) y la
  app lo marca.
