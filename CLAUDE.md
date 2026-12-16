# Cuadrochico Crew — contexto para Claude

App web de uso interno de Cuadrochico Café (Monterrey). Los baristas la usan desde el celular.
Se publica con GitHub Pages desde este repositorio, que es PÚBLICO: nunca escribas claves, PIN ni datos personales aquí.
Responde y escribe textos de la interfaz en español de México, con tono sencillo (los usa el equipo de la barra).

## Estructura
- `index.html`: toda la app en un solo archivo (HTML + CSS + JS). La lógica pura va entre `//LOGIC-START` y `//LOGIC-END` (objeto `Logic`) para poder probarla sin navegador.
- `sw.js`: service worker (copia sin conexión, red primero). Si cambias la lista de archivos de la app, actualiza `ARCHIVOS` y el nombre de la caché.
- `usuarios.js`: usuarios y PIN como hashes PBKDF2. NO lo regeneres ni lo sobrescribas: lo genera el dueño con `generar_pins.html`. No es seguridad real, solo un candado ligero.
- `manifest.webmanifest`, íconos y logos: imagen de la app en el celular.

## Datos
- No hay servidor. El catálogo se lee de pestañas publicadas (CSV) de un Google Sheets; los envíos del equipo (cierres, avisos, horarios, conteos, agotados) van a un Google Form y se leen de su hoja publicada. Los identificadores están en la constante `CSV` y en el objeto del buzón dentro de `index.html`.
- Estado local del teléfono en `localStorage` (claves `cc_*`).
- Si una pestaña del catálogo falla, la app debe seguir funcionando con la copia guardada y mostrar un aviso, nunca quedar en blanco.

## Reglas al cambiar la app
1. Sube la constante `VERSION` (texto "versión N · …") en cada cambio visible para el equipo.
2. Mantén los nombres de usuario con el formato actual; los apodos del horario se enlazan con `Logic.apodoDe`.
3. No agregues dependencias externas ni cargues scripts de terceros: la app debe abrir con señal débil.
4. Prueba la lógica nueva (funciones de `Logic`) y revisa la pantalla en un ancho de celular (390 px).
5. Cada cambio de la app obliga a actualizar la guía en PDF para baristas: avisa en el pull request qué páginas tocan.
6. Los cambios entran por rama y pull request; no los publiques directo en la rama principal.
