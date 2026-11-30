'use strict';
/**
 * Buscador de licitaciones de la Plataforma de Contratación del Sector Público.
 *
 * Funcionamiento observado (inspeccionado con Playwright antes de implementar):
 *  - Buscadores -> enlace "Licitaciones" (id ...:form1:linkFormularioBusqueda) abre el formulario JSF.
 *  - Filtros de fecha: "Fecha publicación desde/hasta" (formato dd-mm-aaaa). Coincide con CUALQUIER
 *    publicación del expediente en ese día (anuncio, pliego, rectificación, adjudicación...).
 *  - No existe campo de texto libre: las palabras clave se aplican después sobre el objeto del contrato.
 *  - CPV: se escribe el código y se pulsa "Añadir" (envío JSF que recarga la página); el filtro es jerárquico.
 *  - Resultados: tabla #myTablaBusquedaCustom, 20 filas por página, botón "Siguiente >>" (envío JSF).
 *  - Cada fila incluye un deeplink estable al detalle: /wps/poc?uri=deeplink:detalle_licitacion&idEvl=...
 *  - Sin ningún criterio el buscador no devuelve tabla.
 */
const config = require('./config');
const log = require('./logger');
const { irA, pulsarYEsperarNavegacion, conReintentos, nuevaPagina } = require('./browser');
const { parsearFecha } = require('./utils');

const SEL = {
  enlaceLicitaciones: 'a[id$=":form1:linkFormularioBusqueda"]',
  fechaDesde: 'input[id$=":form1:textMinFecAnuncioMAQ2"]',
  fechaHasta: 'input[id$=":form1:textMaxFecAnuncioMAQ"]',
  cpvCodigo: 'input[id$=":form1:cpvMultiple:codigoCpv"]',
  cpvAnadir: 'a[id$=":form1:cpvMultiplebuttonAnyadirMultiple"]',
  cpvSeleccionados: '#comboCPVnoPrincipal option',
  botonBuscar: 'input[id$=":form1:button1"]',
  tabla: '#myTablaBusquedaCustom',
  filas: '#myTablaBusquedaCustom > tbody > tr',
  paginaActual: '[id$=":form1:textfooterInfoNumPagMAQ"]',
  paginasTotal: '[id$=":form1:textfooterInfoTotalPaginaMAQ"]',
  totalResultados: '[id$=":form1:textfooterTotalTotalMAQ"]',
  siguiente: 'input.pagination-button[value^="Siguiente"]',
  erroresNegocio: '[id$=":form1:erroresNegocio"]',
};

async function abrirFormulario(page) {
  await irA(page, config.urls.buscadores, { etiqueta: 'Abrir buscadores' });
  await page.waitForSelector(SEL.enlaceLicitaciones);
  await pulsarYEsperarNavegacion(page, page.locator(SEL.enlaceLicitaciones));
  await page.waitForSelector(SEL.fechaDesde, { state: 'visible' });
}

async function anadirCpv(page, codigo) {
  await page.fill(SEL.cpvCodigo, codigo);
  await pulsarYEsperarNavegacion(page, page.locator(SEL.cpvAnadir));
  await page.waitForSelector(SEL.fechaDesde, { state: 'visible' });
  const seleccionados = await page.$$eval(SEL.cpvSeleccionados, (os) => os.map((o) => o.value));
  if (!seleccionados.includes(codigo)) throw new Error(`El CPV ${codigo} no quedó seleccionado`);
  log.info(`CPV añadido al filtro: ${codigo}`);
}

async function lanzarBusqueda(page, { fecha, cpv = [] }) {
  const { d, m, y } = parsearFecha(fecha);
  const fechaForm = `${d}-${m}-${y}`;
  for (const c of cpv) await anadirCpv(page, c);
  // Las fechas se rellenan al final: los envíos de "Añadir CPV" recargan el formulario.
  await page.fill(SEL.fechaDesde, fechaForm);
  await page.fill(SEL.fechaHasta, fechaForm);
  await pulsarYEsperarNavegacion(page, page.locator(SEL.botonBuscar));
}

async function leerPaginacion(page) {
  const txt = async (s) => (await page.locator(s).first().innerText()).trim();
  return {
    pagina: Number(await txt(SEL.paginaActual)),
    totalPaginas: Number(await txt(SEL.paginasTotal)),
    totalResultados: Number((await txt(SEL.totalResultados)).replace(/\D/g, '')),
  };
}

async function extraerFilas(page) {
  return page.$$eval(SEL.filas, (trs) =>
    trs.map((tr) => {
      const limpiar = (s) => (s || '').replace(/\s+/g, ' ').trim();
      const td = tr.querySelectorAll(':scope > td');
      const enlace = td[0]?.querySelector('a[id*="enlaceExpediente_"]');
      const deeplink = td[0]?.querySelector('a[href*="deeplink:detalle_licitacion"]');
      const idLic = (enlace?.getAttribute('onclick') || '').match(/'idLicitacion','(\d+)'/);
      const url = deeplink ? deeplink.href : null;
      const idEvl = url ? new URL(url).searchParams.get('idEvl') : null;
      const tipo = [...(td[1]?.querySelectorAll(':scope > div') || [])].map((d) => limpiar(d.innerText)).filter(Boolean);
      return {
        expediente: limpiar(td[0]?.querySelector('[id*=":textoEnlace_"]')?.innerText),
        idLicitacion: idLic ? idLic[1] : null,
        idEvl,
        url,
        objeto: limpiar(td[0]?.querySelector(':scope > div:last-child')?.innerText),
        tipoContrato: tipo[0] || '',
        subtipoContrato: tipo[1] || '',
        estado: limpiar(td[2]?.innerText),
        importe: limpiar(td[3]?.innerText),
        fechaPresentacion: limpiar(td[4]?.innerText),
        organo: limpiar(td[5]?.innerText),
      };
    }),
  );
}

/**
 * Ejecuta una búsqueda y recorre todas sus páginas.
 * @returns {{ filas: object[], total: number, completa: boolean }}
 */
async function buscar(ctx, { nombre, fecha, cpv = [], maxPaginas = config.busqueda.maxPaginas }) {
  const page = await nuevaPagina(ctx);
  const filas = [];
  let completa = false;
  let total = 0;
  try {
    await conReintentos(
      async () => {
        await abrirFormulario(page);
        await lanzarBusqueda(page, { fecha, cpv });
      },
      { etiqueta: `Búsqueda "${nombre}"` },
    );

    if ((await page.locator(SEL.tabla).count()) === 0) {
      const msg = (await page.locator(SEL.erroresNegocio).first().innerText().catch(() => '')).trim();
      log.info(`Búsqueda "${nombre}": sin resultados${msg ? ` (${msg})` : ''}`);
      return { filas, total: 0, completa: true };
    }

    let pag = await leerPaginacion(page);
    total = pag.totalResultados;
    log.info(`Búsqueda "${nombre}": ${total} resultados en ${pag.totalPaginas} páginas`);

    for (;;) {
      const nuevas = await extraerFilas(page);
      nuevas.forEach((f) => (f.pagina = pag.pagina));
      filas.push(...nuevas);
      log.info(`  [${nombre}] página ${pag.pagina}/${pag.totalPaginas}: ${nuevas.length} filas (acumuladas ${filas.length})`);

      if (pag.pagina >= pag.totalPaginas) {
        completa = true;
        break;
      }
      if (pag.pagina >= maxPaginas) {
        log.warn(`[${nombre}] límite de ${maxPaginas} páginas alcanzado`);
        break;
      }
      const anterior = pag.pagina;
      await conReintentos(
        async () => {
          // Si un intento anterior sí llegó a avanzar, no volver a pulsar.
          const actual = await leerPaginacion(page).catch(() => null);
          if (actual && actual.pagina === anterior + 1) {
            pag = actual;
            return;
          }
          const boton = page.locator(SEL.siguiente).first();
          if ((await boton.count()) === 0) throw new Error('No se encuentra el botón "Siguiente"');
          await pulsarYEsperarNavegacion(page, boton);
          pag = await leerPaginacion(page);
          if (pag.pagina !== anterior + 1) throw new Error(`Paginación inesperada: ${anterior} -> ${pag.pagina}`);
        },
        { etiqueta: `[${nombre}] pasar a la página ${anterior + 1}` },
      );
    }
  } catch (err) {
    log.incidencia(`Búsqueda ${nombre}`, `Interrumpida tras ${filas.length} filas: ${err.message.split('\n')[0]}`);
  } finally {
    await page.close().catch(() => {});
  }
  if (total && filas.length !== total && completa) {
    log.warn(`[${nombre}] filas extraídas (${filas.length}) distintas del total anunciado (${total})`);
  }
  return { filas, total, completa };
}

module.exports = { buscar, SEL };
