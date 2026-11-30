'use strict';
/**
 * Gestión de Playwright/Chromium: lanzamiento, contextos, navegación segura y reintentos.
 */
const { chromium } = require('playwright');
const config = require('./config');
const log = require('./logger');
const { sleep } = require('./utils');

// Página que devuelve el WAF (F5) de la plataforma cuando rechaza una petición.
const MARCAS_BLOQUEO = ['The requested URL was rejected'];

async function lanzarNavegador({ headless = config.navegador.headless } = {}) {
  log.info(`Lanzando Chromium (headless=${headless})`);
  return chromium.launch({ headless });
}

async function nuevoContexto(browser) {
  const ctx = await browser.newContext({
    locale: 'es-ES',
    timezoneId: 'Europe/Madrid',
    userAgent: config.navegador.userAgent,
    viewport: config.navegador.viewport,
    acceptDownloads: true,
    extraHTTPHeaders: { 'Accept-Language': 'es-ES,es;q=0.9' },
  });
  ctx.setDefaultTimeout(config.navegador.timeoutAccionMs);
  ctx.setDefaultNavigationTimeout(config.navegador.timeoutNavegacionMs);
  return ctx;
}

async function nuevaPagina(ctx) {
  const page = await ctx.newPage();
  // El portal usa alert() para validaciones del formulario: se registran y se aceptan.
  page.on('dialog', async (d) => {
    log.warn(`Diálogo del navegador: ${d.message()}`);
    await d.accept().catch(() => {});
  });
  return page;
}

async function estaBloqueada(page) {
  const html = await page.content().catch(() => '');
  return MARCAS_BLOQUEO.some((m) => html.includes(m));
}

/** Ejecuta fn con reintentos y espera exponencial. */
async function conReintentos(fn, { etiqueta = 'operación', reintentos = config.navegador.reintentos, esperaBaseMs = 3000 } = {}) {
  let ultimoError;
  for (let intento = 1; intento <= reintentos; intento++) {
    try {
      return await fn(intento);
    } catch (err) {
      ultimoError = err;
      if (intento < reintentos) {
        const espera = esperaBaseMs * 2 ** (intento - 1);
        log.warn(`${etiqueta}: intento ${intento}/${reintentos} fallido (${err.message.split('\n')[0]}). Reintentando en ${espera} ms`);
        await sleep(espera);
      }
    }
  }
  throw ultimoError;
}

/** page.goto con detección de bloqueo del WAF, errores 5xx y reintentos. */
async function irA(page, url, { waitUntil = 'networkidle', etiqueta } = {}) {
  return conReintentos(
    async () => {
      const resp = await page.goto(url, { waitUntil });
      if (await estaBloqueada(page)) throw new Error('Petición rechazada por el WAF del portal');
      if (resp && resp.status() >= 500) throw new Error(`HTTP ${resp.status()}`);
      await sleep(config.navegador.esperaEntrePeticionesMs);
      return resp;
    },
    { etiqueta: etiqueta || `Navegar a ${url.slice(0, 90)}` },
  );
}

/**
 * Pulsa un elemento que provoca un envío JSF (recarga completa) y espera a la nueva página.
 * Los botones del buscador (Buscar, Añadir CPV, Siguiente) hacen POST y recargan el documento,
 * así que se espera a la navegación del frame principal y al evento "load".
 */
async function pulsarYEsperarNavegacion(page, locator) {
  await Promise.all([
    page.waitForEvent('framenavigated', {
      predicate: (f) => f === page.mainFrame(),
      timeout: config.navegador.timeoutNavegacionMs,
    }),
    locator.click(),
  ]);
  await page.waitForLoadState('load');
  if (await estaBloqueada(page)) throw new Error('Petición rechazada por el WAF del portal');
  await sleep(config.navegador.esperaEntrePeticionesMs);
}

module.exports = {
  lanzarNavegador,
  nuevoContexto,
  nuevaPagina,
  conReintentos,
  irA,
  pulsarYEsperarNavegacion,
  estaBloqueada,
};
