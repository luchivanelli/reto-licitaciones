# Scraper de licitaciones (PLACSP)

Scraper de la [Plataforma de Contratación del Sector Público](https://contrataciondelestado.es) con Node.js y Playwright (Chromium).

Objetivo: licitaciones **publicadas el 24/11/2026** de **desarrollo web, software e IA** con **importe inferior a 70.000 €**, con sus datos básicos y 4 bloques extraídos de los pliegos (PCAP/PPT): *Qué piden*, *Cuánto pagan*, *Baremo* y *Cierre*.

## Uso

```bash
npm install          # instala las dependencias (versiones fijadas) y Chromium (postinstall)
npm run scrape       # ejecución completa con la configuración de src/config.js
```

Opciones (`npm run scrape -- --opcion`):

| Opción | Efecto |
|---|---|
| `--fecha=24/11/2026` | Fecha de publicación (por defecto, la de `config.js`) |
| `--importe-max=70000` | Importe máximo sin IVA (estrictamente inferior) |
| `--criterio-fecha=cualquier-publicacion` | Incluir expedientes con cualquier publicación ese día (por defecto: `primer-anuncio`) |
| `--no-barrido` | Solo la búsqueda por CPV (mucho más rápida) |
| `--no-cpv` | Solo el barrido completo por fecha |
| `--max=N` / `--max-paginas=N` | Limitar el número de expedientes o de páginas (pruebas) |
| `--no-descargas` | Solo el listado y las fichas, sin pliegos |
| `--reprocesar` | Repetir expedientes ya procesados en una ejecución anterior |
| `--headed` | Ver el navegador |

`npm run scrape:prueba` equivale a `--no-barrido --max=5`.

`npm run informe` regenera `informe.md` e `informe.xlsx` desde `resultados.json` sin volver a scrapear; con `-- --reanalizar` vuelve a analizar los pliegos ya descargados (útil tras mejorar `analyzer.js`).

## Salida (`output/<aaaa-mm-dd>/`)

- `informe.md`: tabla resumen y, por licitación, datos básicos + Qué piden / Cuánto pagan / Baremo (criterio | puntos | cómo se calcula, fórmula del precio y anormalidad) / Cierre, con fichero y página de cada dato; anexo de descartadas
- `informe.xlsx` (hojas: Licitaciones, Baremo, Documentos, Descartadas, Incidencias, Parámetros)
- `expedientes/<nº expediente>/`: `PCAP__*.pdf`, `PPT__*.pdf`, su texto (`.txt`), `ficha.json`, `documentos.json` (manifiesto con SHA-256) y `analisis.json`
- `candidatos.json` (todos los resultados de la fecha con su relevancia), `resultados.json`, `logs/`

Si se vuelve a ejecutar, los expedientes ya procesados y los documentos ya descargados se reutilizan.

## Cómo funciona la web (y por qué el scraper hace lo que hace)

- El formulario de licitaciones (JSF) **no tiene búsqueda por texto libre**. Por eso se busca por fecha (y por CPV) y las palabras clave se aplican al *objeto del contrato* de cada resultado.
- El filtro «Fecha publicación» incluye los expedientes que tuvieron **cualquier** publicación ese día (anuncio, pliego, rectificación, adjudicación…). Por eso se comprueba en la ficha que el **primer anuncio de licitación** sea de esa fecha.
- Importe: presupuesto base de licitación sin impuestos (columna «Importe» del buscador y ficha). El importe con IVA se toma del pliego; si no figura, se calcula al 21 % y se indica.
- La extracción de los bloques es determinista (regex + secciones), en castellano y catalán. Cuando un pliego remite a un documento no publicado, no tiene baremo de puntos (p. ej. negociado) o es un PDF escaneado, el informe lo indica en lugar de inventar datos.
- Los botones Buscar, Añadir CPV y Siguiente recargan la página completa; la paginación es de 20 filas por página.
- Expedientes nativos: el documento «Pliego» enlaza al PCAP y al PPT. En los de plataformas autonómicas agregadas, los pliegos se clasifican por nombre o por contenido; algunas plataformas (p. ej. Junta de Andalucía) no publican los pliegos en PLACSP y aparece como incidencia con el enlace de origen.
- El WAF del portal rechaza el user-agent «HeadlessChrome», así que se usa uno de Chrome estándar.

## Módulos (`src/`)

`browser.js` (Playwright, reintentos, WAF) · `search.js` (formulario, filtros, paginación) · `scraper.js` (ficha del expediente) · `documents.js` (localización y descarga de PCAP/PPT) · `analyzer.js` (extracción de datos de los PDF) · `exporter.js` (Markdown/Excel) · `index.js` (orquestación) · `config.js` · `logger.js` · `utils.js`
