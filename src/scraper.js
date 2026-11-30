'use strict';
/**
 * Extracción de la ficha de detalle de cada expediente (deeplink detalle_licitacion).
 *
 * Estructura observada:
 *  - Campos como pares <span id="...:form1:label_X"> / "...:form1:text_X..." dentro de un div.flex-inline.
 *  - Expedientes nativos de PLACE: tabla #myTablaDetalleVISUOE (fecha | tipo de documento | enlaces
 *    html/xml/pdf a GetDocumentByIdServlet) y tabla "...:form1:TableEx1_Aux" (otros documentos).
 *  - Expedientes de plataformas agregadas (CCAA): #myTablaDetallePublicacionesPlatAgreVISUOE y
 *    #myTablaDetallePliegosPlatAgreVISUOE (nombre del fichero | enlace a la plataforma de origen).
 */
const log = require('./logger');
const { irA, nuevaPagina, conReintentos } = require('./browser');

// Clave del id del portal -> nombre de campo en nuestros datos
const CAMPOS = {
  OC: 'organo',
  Expediente: 'expediente',
  ObjetoContrato: 'objeto',
  EnlaceLic: 'enlaceLicitacion',
  Estado: 'estado',
  FinanciacionUE: 'financiacionUE',
  Presupuesto: 'presupuestoSinImpuestos',
  ValorContrato: 'valorEstimado',
  TipoContrato: 'tipoContrato',
  CPV: 'cpv',
  LugarEjecucion: 'lugarEjecucion',
  SistemaContratacion: 'sistemaContratacion',
  Procedimiento: 'procedimiento',
  TipoTramitacion: 'tipoTramitacion',
  PresentacionOferta: 'metodoPresentacion',
  FechaPresentacionOferta: 'fechaFinPresentacion',
};

async function extraerDetalle(page) {
  return page.evaluate(() => {
    const limpiar = (s) => (s || '').replace(/\s+/g, ' ').trim();
    const campos = {};
    document.querySelectorAll('span[id*=":form1:label_"]').forEach((label) => {
      const clave = label.id.split(':form1:label_')[1];
      if (!clave || clave in campos) return;
      const cont = label.closest('.flex-inline');
      if (!cont) return;
      // Preferir el span de valor (text_X...) para no arrastrar textos auxiliares.
      const valorEl = [...cont.querySelectorAll('[id*=":form1:text_"]')].find((e) => limpiar(e.innerText));
      let valor = valorEl ? limpiar(valorEl.innerText) : limpiar(cont.innerText);
      const etiqueta = limpiar(label.innerText);
      if (!valorEl && valor.startsWith(etiqueta)) valor = limpiar(valor.slice(etiqueta.length));
      campos[clave] = { etiqueta, valor };
    });

    const filas = (sel) => [...document.querySelectorAll(`${sel} > tbody > tr`)];
    const docsNativos = filas('#myTablaDetalleVISUOE').map((tr) => ({
      fecha: limpiar(tr.children[0]?.innerText),
      tipo: limpiar(tr.children[1]?.innerText),
      enlaces: [...tr.querySelectorAll('a[href*="GetDocument"]')].map((a) => ({
        formato: limpiar(a.querySelector('img')?.alt).replace(/^Documento\s+/i, '').toLowerCase(),
        url: a.href,
      })),
    }));
    const docsGenerales = filas('[id$=":form1:TableEx1_Aux"]').map((tr) => ({
      fecha: limpiar(tr.children[0]?.innerText),
      nombre: limpiar(tr.children[1]?.innerText),
      url: tr.querySelector('a[href*="GetDocument"]')?.href || null,
    }));
    const pliegosAgregados = filas('#myTablaDetallePliegosPlatAgreVISUOE').map((tr) => ({
      nombre: limpiar(tr.children[0]?.innerText),
      url: tr.querySelector('a[href]')?.href || null,
    }));
    const publicacionesAgregadas = filas('#myTablaDetallePublicacionesPlatAgreVISUOE').map((tr) => ({
      fecha: limpiar(tr.children[0]?.innerText),
      tipo: limpiar(tr.children[1]?.innerText),
      medio: limpiar(tr.children[2]?.innerText),
    }));
    return { campos, docsNativos, docsGenerales, pliegosAgregados, publicacionesAgregadas };
  });
}

/**
 * Abre el deeplink de un expediente y devuelve sus datos estructurados.
 */
async function scrapearExpediente(ctx, fila) {
  const page = await nuevaPagina(ctx);
  try {
    return await conReintentos(
      async () => {
        await irA(page, fila.url, { etiqueta: `Detalle ${fila.expediente}` });
        await page.waitForSelector('span[id$=":form1:label_Expediente"]', { timeout: 45000 });
        const bruto = await extraerDetalle(page);
        const datos = {};
        for (const [clave, campo] of Object.entries(CAMPOS)) {
          if (bruto.campos[clave]) datos[campo] = bruto.campos[clave].valor;
        }
        const esAgregada = bruto.pliegosAgregados.length > 0 || bruto.publicacionesAgregadas.length > 0;
        log.debug(`Detalle ${fila.expediente}`, { esAgregada, docs: bruto.docsNativos.length });
        return {
          ...datos,
          urlDetalle: page.url(),
          esPlataformaAgregada: esAgregada,
          docsNativos: bruto.docsNativos,
          docsGenerales: bruto.docsGenerales,
          pliegosAgregados: bruto.pliegosAgregados,
          publicacionesAgregadas: bruto.publicacionesAgregadas,
          camposBrutos: bruto.campos,
        };
      },
      { etiqueta: `Detalle ${fila.expediente}` },
    );
  } finally {
    await page.close().catch(() => {});
  }
}

module.exports = { scrapearExpediente };
