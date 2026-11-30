'use strict';
/**
 * Regenera informe.md e informe.xlsx desde output/<fecha>/resultados.json, sin volver a scrapear.
 *   npm run informe                      solo regenera los informes
 *   npm run informe -- --reanalizar      vuelve a analizar los pliegos ya descargados (tras mejorar
 *                                        analyzer.js) y reaplica el filtro temático por CPV
 *   --fecha=24/11/2026                   otra fecha
 */
const path = require('path');
const config = require('./config');
const { exportar } = require('./exporter');
const { analizarExpediente } = require('./analyzer');
const { leerJson, escribirJson, parsearFecha, parsearArgs, cpvPrincipalEnTematica } = require('./utils');

(async () => {
  const args = parsearArgs(process.argv.slice(2));
  const { d, m, y } = parsearFecha(args.fecha || config.fechaPublicacion);
  const dir = path.join(config.salida.raiz, `${y}-${m}-${d}`);
  const rutaRes = path.join(dir, 'resultados.json');
  const res = leerJson(rutaRes);
  if (!res) throw new Error(`No existe ${rutaRes}: ejecuta antes "npm run scrape"`);
  res.descartadas = res.descartadas || [];
  res.incidencias = res.incidencias || [];

  if (args.reanalizar) {
    const filtroCpv = { permitidos: config.busqueda.cpvPrincipalPermitido, excluidos: config.busqueda.cpvPrincipalExcluido };
    const quedan = [];
    for (const e of res.expedientes) {
      if (e.relevancia === 'CPV' && !cpvPrincipalEnTematica(e.cpv, filtroCpv)) {
        res.descartadas.push({ expediente: e.expediente, objeto: e.objeto, organo: e.organo, importe: e.importe, presupuestoSinImpuestos: e.presupuestoSinImpuestos, url: e.url, motivo: `Sin palabras clave y CPV principal fuera de la temática (${(e.cpv || '').slice(0, 60)})` });
        console.log(`descartada por CPV: ${e.expediente}`);
        continue;
      }
      if (e.carpeta) {
        const dirExp = path.join(dir, e.carpeta);
        const ficha = leerJson(path.join(dirExp, 'ficha.json'), {});
        e.analisis = await analizarExpediente(dirExp, e.documentos || [], { ...(ficha.detalle || {}), importe: e.importe });
        e.pcap = e.analisis.tienePCAP;
        e.ppt = e.analisis.tienePPT;
        escribirJson(path.join(dirExp, 'analisis.json'), e.analisis);
        console.log(`reanalizada: ${e.expediente} (baremo: ${e.analisis.baremo.filas.length} criterios, total ${e.analisis.baremo.total})`);
      }
      quedan.push(e);
    }
    res.expedientes = quedan;
    res.estadisticas = { ...res.estadisticas, seleccionadas: quedan.length, descartadas: res.descartadas.length, conPCAP: quedan.filter((e) => e.pcap).length, conPPT: quedan.filter((e) => e.ppt).length };
    res.generadoEn = new Date().toISOString();
    escribirJson(rutaRes, res);
  }

  const { rutaMd, rutaXlsx } = await exportar(res, dir);
  console.log(`Licitaciones: ${res.expedientes.length} · descartadas: ${res.descartadas.length}`);
  console.log(`Informe Markdown: ${rutaMd}\nInforme Excel:    ${rutaXlsx}`);
})().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
