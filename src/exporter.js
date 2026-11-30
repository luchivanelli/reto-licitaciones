'use strict';
/**
 * Informe Markdown y Excel con el formato del reto:
 *   datos básicos (expediente, órgano, título, enlace) + 4 bloques extraídos de los pliegos:
 *   Qué piden · Cuánto pagan · Baremo · Cierre.
 */
const fs = require('fs');
const path = require('path');
const ExcelJS = require('exceljs');

const eur = (n) => (n == null || Number.isNaN(n) ? '—' : `${n.toLocaleString('es-ES', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} €`);
const md = (v) => String(v ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim() || '—';
const recortar = (s, n) => (s && s.length > n ? `${s.slice(0, n - 1)}…` : s || '');
const fte = (f) => (f ? ` _(${f})_` : '');

/** Resumen plano de una licitación (lo usan Markdown y Excel). */
function resumen(e) {
  const a = e.analisis;
  const p = a?.cuantoPagan;
  const b = a?.baremo;
  const c = a?.cierre;
  return {
    expediente: e.expediente,
    organo: e.organo,
    titulo: e.objeto,
    url: e.url,
    quePiden: a?.quePiden.texto || e.objeto,
    sinIva: p?.sinIva ?? null,
    conIva: p?.conIva?.valor ?? null,
    impuesto: p?.conIva?.impuesto || '',
    duracion: p?.duracion?.valor || '—',
    prorrogas: p?.prorrogas?.valor || '—',
    formaPago: p?.formaPago?.valor || '—',
    formaPagoExtracto: p?.formaPago?.extracto || '',
    baremo: b?.filas || [],
    baremoTotal: b?.total ?? null,
    baremoRevisar: b?.revisar ?? true,
    baremoReferencia: b?.referencia || null,
    formula: b?.formulaPrecio?.texto || null,
    anormalidad: b?.anormalidad?.texto || null,
    cierreFecha: c?.fecha?.valor || e.fechaFinPresentacion || '—',
    cierreLugar: c?.lugar?.valor || e.metodoPresentacion || '—',
  };
}

/* ----------------------------------- Markdown ----------------------------------- */

function generarMarkdown(res) {
  const { parametros: P, estadisticas: E } = res;
  const L = [];
  L.push(`# Licitaciones de desarrollo web, software e IA — publicadas el ${P.fecha}`);
  L.push('');
  L.push(`**${E.seleccionadas} licitaciones** con importe inferior a ${eur(P.importeMaximoSinIva)} (sin IVA). Fuente: Plataforma de Contratación del Sector Público. Generado el ${new Date(res.generadoEn).toLocaleString('es-ES', { timeZone: 'Europe/Madrid' })}.`);
  L.push('');
  L.push('| # | Expediente | Título | Órgano de contratación | Sin IVA | Cierre | Baremo |');
  L.push('|---|---|---|---|---|---|---|');
  res.expedientes.forEach((e, i) => {
    const r = resumen(e);
    const baremo = r.baremo.length ? r.baremo.map((f) => `${recortar(f.criterio, 30)} ${f.puntos}`).join(' · ') : 'Ver ficha';
    L.push(`| ${i + 1} | [${md(r.expediente)}](${r.url}) | ${md(recortar(r.titulo, 110))} | ${md(r.organo)} | ${eur(r.sinIva)} | ${md(r.cierreFecha)} | ${md(recortar(baremo, 90))} |`);
  });
  L.push('');

  res.expedientes.forEach((e, i) => {
    const r = resumen(e);
    const a = e.analisis;
    L.push('---');
    L.push('');
    L.push(`## ${i + 1}. ${r.titulo}`);
    L.push('');
    L.push(`- **Expediente:** ${r.expediente}`);
    L.push(`- **Órgano de contratación:** ${r.organo || '—'}`);
    L.push(`- **Enlace:** ${r.url}`);
    if (e.esPlataformaAgregada && e.enlaceLicitacion) L.push(`- **Plataforma de origen:** ${e.enlaceLicitacion}`);
    const docs = (e.documentos || []).filter((x) => x.ok).map((x) => x.archivo);
    L.push(`- **Pliegos analizados:** ${docs.length ? docs.join(', ') : 'ninguno disponible en PLACSP'}`);
    if (e.error) L.push(`- ⚠️ **Error de proceso:** ${e.error}`);
    (a?.documentos || []).filter((x) => x.nota).forEach((x) => L.push(`- ⚠️ ${x.archivo}: ${x.nota}`));
    L.push('');

    L.push('### Qué piden');
    L.push('');
    L.push(r.quePiden.split('\n').join('  \n'));
    L.push('');

    L.push('### Cuánto pagan');
    L.push('');
    const p = a?.cuantoPagan;
    L.push(`- **Importe sin IVA:** ${eur(r.sinIva)}`);
    L.push(`- **Importe con IVA:** ${eur(r.conIva)}${r.impuesto ? ` (${r.impuesto})` : ''}${fte(p?.conIva?.fuente)}`);
    if (p?.valorEstimado && p.valorEstimado !== r.sinIva) L.push(`- **Valor estimado (incluye prórrogas/modificaciones):** ${eur(p.valorEstimado)}`);
    L.push(`- **Duración:** ${r.duracion}${fte(p?.duracion?.fuente)}`);
    L.push(`- **Prórrogas:** ${r.prorrogas}${fte(p?.prorrogas?.fuente)}`);
    L.push(`- **Forma de pago:** ${r.formaPago}${fte(p?.formaPago?.fuente)}`);
    if (r.formaPagoExtracto) L.push(`  > ${md(recortar(r.formaPagoExtracto, 280))}`);
    L.push('');

    L.push('### Baremo');
    L.push('');
    if (r.baremo.length) {
      L.push('| Criterio | Puntos | Cómo se calcula |');
      L.push('|---|---|---|');
      r.baremo.forEach((f) => L.push(`| ${md(f.criterio)} | ${f.puntos}${f.unidad === '%' ? ' %' : ''} | ${md(f.calculo)} |`));
      L.push(`| **Total** | **${r.baremoTotal}** | ${r.baremoRevisar ? '⚠️ revisar en el pliego (el total no suma 100 o puede haber subcriterios)' : ''} |`);
    } else if (r.baremoReferencia) {
      L.push(`No se detectó una tabla de puntuación en los pliegos publicados. Texto de la sección de criterios${fte(a?.baremo?.seccion?.fuente)}:`);
      L.push('');
      L.push(`> ${md(r.baremoReferencia)}`);
    } else {
      L.push('No disponible en los pliegos publicados en PLACSP.');
    }
    L.push('');
    L.push(`- **Fórmula del precio:** ${r.formula ? md(r.formula) : '—'}${fte(a?.baremo?.formulaPrecio?.fuente)}`);
    L.push(`- **Anormalidad / baja temeraria:** ${r.anormalidad ? md(r.anormalidad) : '—'}${fte(a?.baremo?.anormalidad?.fuente)}`);
    L.push('');

    L.push('### Cierre');
    L.push('');
    L.push(`- **Fecha y hora límite:** ${r.cierreFecha}${fte(a?.cierre?.fecha?.fuente)}`);
    L.push(`- **Dónde se presenta:** ${r.cierreLugar}${fte(a?.cierre?.lugar?.fuente)}`);
    L.push('');
  });

  L.push('---');
  L.push('');
  L.push('## Metodología');
  L.push('');
  L.push(`- Buscador de licitaciones de PLACSP con "Fecha publicación" = ${P.fecha}: ${P.busquedas.map((b) => `${b.nombre}: ${b.filasExtraidas}/${b.total} filas${b.completa ? '' : ' (incompleta)'}`).join('; ')}.`);
  L.push(`- Temática: palabras clave en el título (sin tildes ni mayúsculas)${P.cpv.length ? ` o CPV ${P.cpv.join('/')}` : ''}. El buscador de PLACSP no tiene búsqueda por texto libre.`);
  L.push(`- Importe: presupuesto base de licitación sin impuestos < ${eur(P.importeMaximoSinIva)}.`);
  L.push(
    P.criterioFecha === 'primer-anuncio'
      ? `- Fecha: el buscador devuelve los expedientes con *cualquier* publicación ese día; solo se incluyen aquellos cuyo **primer anuncio de licitación** es del ${P.fecha}.`
      : '- Fecha: cualquier publicación del expediente ese día.',
  );
  L.push('- Bloques: extraídos automáticamente del texto de los PCAP/PPT; cada dato indica fichero y página. La fecha de cierre procede de la ficha oficial de PLACSP. Si el total con IVA no figura en el pliego, se calcula al 21 % y se indica.');
  L.push(`- Resultados: ${E.unicos} expedientes únicos ese día · ${E.tematica} de temática · ${E.seleccionadas} seleccionados · ${E.descartadas} descartados (ver anexo).`);
  L.push('');
  L.push('## Anexo: descartadas por fecha o importe');
  L.push('');
  if (!res.descartadas.length) L.push('Ninguna.');
  else {
    L.push('| Expediente | Título | Motivo |');
    L.push('|---|---|---|');
    res.descartadas.forEach((x) => L.push(`| [${md(x.expediente)}](${x.url}) | ${md(recortar(x.objeto, 100))} | ${md(x.motivo)} |`));
  }
  L.push('');
  L.push('## Incidencias');
  L.push('');
  if (!res.incidencias.length) L.push('Sin incidencias.');
  res.incidencias.forEach((x) => L.push(`- \`${x.contexto}\`: ${x.mensaje}`));
  L.push('');
  return L.join('\n');
}

/* ------------------------------------ Excel ------------------------------------- */

function cabecera(ws) {
  const fila = ws.getRow(1);
  fila.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  fila.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F4E79' } };
  fila.alignment = { vertical: 'middle', wrapText: true };
  fila.height = 30;
  ws.views = [{ state: 'frozen', ySplit: 1 }];
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: ws.columnCount } };
}
const enlace = (url, texto) => (url ? { text: texto, hyperlink: url } : '');
const ajustar = (row) => (row.alignment = { vertical: 'top', wrapText: true });

async function generarExcel(res, ruta) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'scraper-licitaciones';
  wb.created = new Date(res.generadoEn);

  const ws = wb.addWorksheet('Licitaciones');
  ws.columns = [
    { header: '#', key: 'n', width: 4 },
    { header: 'Expediente', key: 'expediente', width: 20 },
    { header: 'Órgano de contratación', key: 'organo', width: 32 },
    { header: 'Título', key: 'titulo', width: 50 },
    { header: 'Enlace', key: 'url', width: 12 },
    { header: 'Qué piden', key: 'quePiden', width: 70 },
    { header: 'Importe sin IVA (€)', key: 'sinIva', width: 14, style: { numFmt: '#,##0.00' } },
    { header: 'Importe con IVA (€)', key: 'conIva', width: 14, style: { numFmt: '#,##0.00' } },
    { header: 'Impuesto', key: 'impuesto', width: 18 },
    { header: 'Duración', key: 'duracion', width: 16 },
    { header: 'Prórrogas', key: 'prorrogas', width: 16 },
    { header: 'Forma de pago', key: 'formaPago', width: 24 },
    { header: 'Baremo (criterio: puntos)', key: 'baremo', width: 45 },
    { header: 'Fórmula del precio', key: 'formula', width: 55 },
    { header: 'Anormalidad / baja temeraria', key: 'anormalidad', width: 60 },
    { header: 'Cierre (fecha y hora)', key: 'cierreFecha', width: 17 },
    { header: 'Dónde se presenta', key: 'cierreLugar', width: 40 },
    { header: 'Categorías', key: 'categorias', width: 20 },
    { header: 'Carpeta pliegos', key: 'carpeta', width: 26 },
    { header: 'Avisos', key: 'avisos', width: 40 },
  ];
  res.expedientes.forEach((e, i) => {
    const r = resumen(e);
    const avisos = [e.error, ...(e.analisis?.documentos || []).map((x) => x.nota), r.baremoRevisar ? 'Baremo: revisar' : null].filter(Boolean).join(' · ');
    const row = ws.addRow({
      n: i + 1,
      expediente: r.expediente,
      organo: r.organo,
      titulo: r.titulo,
      url: enlace(r.url, 'PLACSP'),
      quePiden: r.quePiden,
      sinIva: r.sinIva,
      conIva: r.conIva,
      impuesto: r.impuesto,
      duracion: r.duracion,
      prorrogas: r.prorrogas,
      formaPago: r.formaPago,
      baremo: r.baremo.length ? r.baremo.map((f) => `${f.criterio}: ${f.puntos}${f.unidad === '%' ? '%' : ''}`).join('\n') : r.baremoReferencia ? `Sin tabla de puntos. ${recortar(r.baremoReferencia, 300)}` : '—',
      formula: r.formula || '—',
      anormalidad: r.anormalidad || '—',
      cierreFecha: r.cierreFecha,
      cierreLugar: r.cierreLugar,
      categorias: (e.categorias || []).join(', ') || 'CPV',
      carpeta: e.carpeta || '',
      avisos,
    });
    ajustar(row);
    row.getCell('url').font = { color: { argb: 'FF0563C1' }, underline: true };
  });
  cabecera(ws);

  const wb2 = wb.addWorksheet('Baremo');
  wb2.columns = [
    { header: 'Expediente', key: 'exp', width: 20 },
    { header: 'Criterio', key: 'criterio', width: 50 },
    { header: 'Puntos', key: 'puntos', width: 9 },
    { header: 'Unidad', key: 'unidad', width: 8 },
    { header: 'Cómo se calcula', key: 'calculo', width: 90 },
    { header: 'Fuente', key: 'fuente', width: 40 },
  ];
  for (const e of res.expedientes) {
    const r = resumen(e);
    r.baremo.forEach((f) => ajustar(wb2.addRow({ exp: r.expediente, criterio: f.criterio, puntos: f.puntos, unidad: f.unidad, calculo: f.calculo, fuente: f.fuente })));
    if (r.formula) ajustar(wb2.addRow({ exp: r.expediente, criterio: 'Fórmula del precio', calculo: r.formula, fuente: e.analisis.baremo.formulaPrecio.fuente }));
    if (r.anormalidad) ajustar(wb2.addRow({ exp: r.expediente, criterio: 'Anormalidad / baja temeraria', calculo: r.anormalidad, fuente: e.analisis.baremo.anormalidad.fuente }));
  }
  cabecera(wb2);

  const wd = wb.addWorksheet('Documentos');
  wd.columns = [
    { header: 'Expediente', key: 'exp', width: 20 },
    { header: 'Tipo', key: 'tipo', width: 8 },
    { header: 'Archivo local', key: 'archivo', width: 60 },
    { header: 'Páginas', key: 'paginas', width: 8 },
    { header: 'Estado', key: 'estado', width: 40 },
    { header: 'SHA-256', key: 'sha', width: 20 },
    { header: 'URL', key: 'url', width: 12 },
  ];
  for (const e of res.expedientes) {
    for (const d of e.documentos || []) {
      const an = e.analisis?.documentos.find((x) => x.archivo === d.archivo);
      ajustar(
        wd.addRow({
          exp: e.expediente,
          tipo: an?.tipo || d.tipo,
          archivo: d.archivo ? path.join(e.carpeta, d.archivo) : d.nombre,
          paginas: an?.paginas || '',
          estado: d.ok ? an?.nota || 'OK' : `Error: ${d.error}`,
          sha: d.sha256 || '',
          url: enlace(d.url, 'Descargar'),
        }),
      );
    }
  }
  cabecera(wd);

  const wx = wb.addWorksheet('Descartadas');
  wx.columns = [
    { header: 'Expediente', key: 'expediente', width: 22 },
    { header: 'Título', key: 'objeto', width: 70 },
    { header: 'Órgano', key: 'organo', width: 35 },
    { header: 'Importe (€)', key: 'importe', width: 14 },
    { header: 'Motivo', key: 'motivo', width: 60 },
    { header: 'Enlace', key: 'url', width: 12 },
  ];
  res.descartadas.forEach((x) => ajustar(wx.addRow({ ...x, importe: x.presupuestoSinImpuestos || x.importe, url: enlace(x.url, 'PLACSP') })));
  cabecera(wx);

  const wi = wb.addWorksheet('Incidencias');
  wi.columns = [
    { header: 'Fecha', key: 'fecha', width: 24 },
    { header: 'Contexto', key: 'contexto', width: 36 },
    { header: 'Mensaje', key: 'mensaje', width: 100 },
  ];
  res.incidencias.forEach((x) => ajustar(wi.addRow(x)));
  cabecera(wi);

  const wp = wb.addWorksheet('Parámetros');
  wp.columns = [
    { header: 'Parámetro', key: 'k', width: 34 },
    { header: 'Valor', key: 'v', width: 110 },
  ];
  const P = res.parametros;
  [
    ['Fecha de publicación', P.fecha],
    ['Criterio de fecha', P.criterioFecha],
    ['Importe máximo sin IVA (estricto)', P.importeMaximoSinIva],
    ['CPV', P.cpv.join(', ')],
    ...Object.entries(P.palabrasClave).map(([k, v]) => [`Palabras clave: ${k}`, v.join(', ')]),
    ...P.busquedas.map((b) => [`Búsqueda: ${b.nombre}`, `${b.filasExtraidas}/${b.total} filas${b.completa ? '' : ' (incompleta)'}`]),
    ...Object.entries(res.estadisticas).filter(([, v]) => typeof v !== 'object').map(([k, v]) => [`Estadística: ${k}`, v]),
    ['Generado en', res.generadoEn],
  ].forEach(([k, v]) => ajustar(wp.addRow({ k, v })));
  cabecera(wp);

  await wb.xlsx.writeFile(ruta);
}

/** Escribe con un nombre alternativo si el fichero está bloqueado (p. ej. abierto en Excel). */
async function escribirSeguro(ruta, escribir) {
  try {
    await escribir(ruta);
    return ruta;
  } catch (err) {
    if (!['EBUSY', 'EPERM', 'EACCES'].includes(err.code)) throw err;
    const alt = ruta.replace(/(\.\w+)$/, `_${new Date().toISOString().replace(/[:.]/g, '-')}$1`);
    await escribir(alt);
    console.warn(`AVISO: ${path.basename(ruta)} está abierto o bloqueado; se ha guardado como ${path.basename(alt)}`);
    return alt;
  }
}

async function exportar(res, dirSalida) {
  const rutaMd = await escribirSeguro(path.join(dirSalida, 'informe.md'), async (r) => fs.writeFileSync(r, generarMarkdown(res), 'utf8'));
  const rutaXlsx = await escribirSeguro(path.join(dirSalida, 'informe.xlsx'), (r) => generarExcel(res, r));
  return { rutaMd, rutaXlsx };
}

module.exports = { exportar, generarMarkdown };
