'use strict';
/**
 * Orquestador: npm run scrape [-- opciones]
 *
 * Flujo: búsqueda por fecha (+CPV) → filtro por palabras clave → filtro por importe →
 *        ficha de cada expediente → comprobación de la fecha del anuncio → descarga de PCAP/PPT →
 *        análisis de los pliegos → informe Markdown + Excel.
 *
 * Opciones:
 *   --fecha=24/11/2026     fecha de publicación (dd/mm/aaaa)
 *   --importe-max=70000    importe máximo sin IVA (estrictamente inferior)
 *   --criterio-fecha=X     'primer-anuncio' (por defecto) o 'cualquier-publicacion'
 *   --no-barrido           no recorrer todas las páginas de la fecha (solo búsqueda por CPV)
 *   --no-cpv               no ejecutar la búsqueda por CPV
 *   --max=N                procesar como máximo N expedientes (pruebas)
 *   --max-paginas=N        recorrer como máximo N páginas por búsqueda (pruebas)
 *   --no-descargas         no descargar pliegos (solo listado y fichas)
 *   --reprocesar           volver a procesar expedientes ya completados en una ejecución anterior
 *   --headed               mostrar el navegador
 */
const path = require('path');
const config = require('./config');
const log = require('./logger');
const { lanzarNavegador, nuevoContexto } = require('./browser');
const { buscar } = require('./search');
const { scrapearExpediente } = require('./scraper');
const { localizarPliegos, descargarDocumentos } = require('./documents');
const { analizarExpediente, VERSION_ANALISIS } = require('./analyzer');
const { exportar } = require('./exporter');
const {
  normalizar,
  escaparRegex,
  sanitizarNombre,
  hashCorto,
  asegurarDir,
  leerJson,
  escribirJson,
  parsearFecha,
  parsearArgs,
  parsearImporte,
  fechaATimestamp,
  cpvPrincipalEnTematica,
} = require('./utils');

/* ------------------------------ Palabras clave ------------------------------ */

function compilarPalabrasClave(definicion) {
  const out = [];
  for (const [categoria, lista] of Object.entries(definicion)) {
    for (const k of lista) {
      if (k instanceof RegExp) out.push({ categoria, etiqueta: k.source.replace(/\\b|\\/g, ''), test: (orig) => k.test(orig) });
      else {
        const re = new RegExp(`(^|[^a-z0-9])${escaparRegex(normalizar(k))}(?=[^a-z0-9]|$)`);
        out.push({ categoria, etiqueta: k, test: (_o, norm) => re.test(norm) });
      }
    }
  }
  return out;
}

function evaluarRelevancia(fila, palabras) {
  const norm = normalizar(fila.objeto);
  const hits = palabras.filter((p) => p.test(fila.objeto, norm));
  return {
    coincidencias: [...new Set(hits.map((h) => h.etiqueta))],
    categorias: [...new Set(hits.map((h) => h.categoria))],
  };
}

/** Clave única de un expediente: idEvl del deeplink (o idLicitacion / URL como respaldo). */
const claveExpediente = (f) => f.idEvl || f.idLicitacion || f.url || `${f.expediente}|${f.organo}`;

/** Fechas (dd/mm/aaaa) de los "Anuncio de Licitación" de la ficha, de la más antigua a la más reciente. */
function fechasAnuncioLicitacion(detalle) {
  const filas = [...(detalle.docsNativos || []), ...(detalle.publicacionesAgregadas || [])];
  return filas
    .filter((f) => /^anuncio de licitaci[oó]n$/i.test((f.tipo || '').trim()))
    .map((f) => (f.fecha || '').slice(0, 10))
    .filter(Boolean)
    .sort((a, b) => fechaATimestamp(a) - fechaATimestamp(b));
}

/* --------------------------------- Principal -------------------------------- */

async function main() {
  const args = parsearArgs(process.argv.slice(2));
  const fecha = args.fecha || config.fechaPublicacion;
  const { d, m, y } = parsearFecha(fecha);
  const fechaTxt = `${d}/${m}/${y}`;
  const usarCpv = args.cpv !== false && config.busqueda.cpv.length > 0;
  const barrido = args.barrido !== false && config.busqueda.barridoCompletoPorFecha;
  const max = args.max ? Number(args.max) : Infinity;
  const importeMax = args['importe-max'] ? Number(args['importe-max']) : config.filtros.importeMaximoSinIva;
  const criterioFecha = args['criterio-fecha'] || config.filtros.criterioFecha;

  const dirSalida = asegurarDir(path.join(config.salida.raiz, `${y}-${m}-${d}`));
  const dirExpedientes = asegurarDir(path.join(dirSalida, 'expedientes'));
  const rutaLog = log.iniciar(path.join(dirSalida, 'logs'));
  const rutaResultados = path.join(dirSalida, 'resultados.json');
  const previo = leerJson(rutaResultados, null);

  log.info(`=== Scraper de licitaciones — publicación ${fechaTxt} · importe < ${importeMax} € sin IVA · criterio de fecha: ${criterioFecha} ===`);
  log.info(`Salida: ${dirSalida} · Log: ${rutaLog}`);

  const res = {
    generadoEn: new Date().toISOString(),
    parametros: {
      fecha: fechaTxt,
      importeMaximoSinIva: importeMax,
      criterioFecha,
      cpv: usarCpv ? config.busqueda.cpv : [],
      incluirSoloPorCpv: config.busqueda.incluirSoloPorCpv,
      palabrasClave: Object.fromEntries(Object.entries(config.palabrasClave).map(([k, v]) => [k, v.map(String)])),
      busquedas: [],
    },
    estadisticas: {},
    expedientes: [], // licitaciones que cumplen todos los filtros
    descartadas: [], // relevantes por temática que no cumplen fecha o importe
    incidencias: [],
  };

  const browser = await lanzarNavegador({ headless: !args.headed });
  let todos = [];
  let tematicas = [];
  try {
    /* 1. Búsquedas ----------------------------------------------------------- */
    const busquedas = [];
    if (usarCpv) busquedas.push({ nombre: `fecha+CPV ${config.busqueda.cpv.join(',')}`, origen: 'cpv', cpv: config.busqueda.cpv });
    if (barrido) busquedas.push({ nombre: 'fecha (barrido completo)', origen: 'fecha', cpv: [] });
    if (!busquedas.length) throw new Error('No hay ninguna búsqueda activa (--no-cpv y --no-barrido a la vez)');

    const candidatos = new Map();
    for (const b of busquedas) {
      const ctx = await nuevoContexto(browser); // contexto nuevo: el formulario JSF guarda estado en sesión
      const r = await buscar(ctx, {
        nombre: b.nombre,
        fecha: fechaTxt,
        cpv: b.cpv,
        maxPaginas: args['max-paginas'] ? Number(args['max-paginas']) : config.busqueda.maxPaginas,
      });
      await ctx.close();
      res.parametros.busquedas.push({ nombre: b.nombre, total: r.total, filasExtraidas: r.filas.length, completa: r.completa });
      let nuevos = 0;
      for (const f of r.filas) {
        const k = claveExpediente(f);
        if (candidatos.has(k)) candidatos.get(k).origenes.add(b.origen);
        else {
          candidatos.set(k, { ...f, clave: k, origenes: new Set([b.origen]) });
          nuevos++;
        }
      }
      log.info(`Búsqueda "${b.nombre}": ${r.filas.length} filas, ${nuevos} nuevas (únicas acumuladas: ${candidatos.size})`);
    }

    /* 2. Temática (palabras clave / CPV) ------------------------------------- */
    const palabras = compilarPalabrasClave(config.palabrasClave);
    todos = [...candidatos.values()].map((f) => {
      const rel = evaluarRelevancia(f, palabras);
      const porCpv = f.origenes.has('cpv');
      const relevancia = rel.coincidencias.length ? 'palabras clave' : porCpv && config.busqueda.incluirSoloPorCpv ? 'CPV' : null;
      return { ...f, origenes: [...f.origenes], ...rel, relevancia, importeNum: parsearImporte(f.importe) };
    });
    escribirJson(path.join(dirSalida, 'candidatos.json'), todos);
    tematicas = todos.filter((f) => f.relevancia);

    /* 3. Importe (columna "Importe" del listado = presupuesto sin impuestos) -- */
    const enImporte = [];
    for (const f of tematicas) {
      if (f.importeNum != null && f.importeNum >= importeMax) {
        res.descartadas.push({ ...pickBasicos(f), motivo: `Importe ${f.importe} € ≥ ${importeMax} €` });
      } else enImporte.push(f);
    }
    log.info(`Únicos: ${todos.length} · temática: ${tematicas.length} · importe < ${importeMax} €: ${enImporte.length}`);

    /* 4. Ficha, fecha del anuncio, pliegos y análisis ----------------------- */
    const previos = new Map((previo?.expedientes || []).map((e) => [e.clave, e]));
    const carpetasUsadas = new Map();
    const ctx = await nuevoContexto(browser);
    const aProcesar = enImporte.slice(0, max);
    let i = 0;
    for (const fila of aProcesar) {
      i++;
      const anterior = previos.get(fila.clave);
      if (anterior && !anterior.error && anterior.analisis?.version === VERSION_ANALISIS && !args.reprocesar) {
        log.info(`[${i}/${aProcesar.length}] ${fila.expediente}: reutilizado de una ejecución anterior`);
        res.expedientes.push({ ...anterior, ...pick(fila, ['coincidencias', 'categorias', 'relevancia', 'origenes']) });
        continue;
      }
      log.info(`[${i}/${aProcesar.length}] ${fila.expediente} — ${fila.objeto.slice(0, 90)}`);

      const exp = { ...fila, documentos: [], analisis: null, pcap: false, ppt: false };
      try {
        const detalle = await scrapearExpediente(ctx, fila);
        Object.assign(
          exp,
          stripVacios(
            pick(detalle, [
              'organo', 'objeto', 'estado', 'presupuestoSinImpuestos', 'valorEstimado', 'tipoContrato', 'cpv', 'lugarEjecucion',
              'procedimiento', 'tipoTramitacion', 'sistemaContratacion', 'metodoPresentacion', 'fechaFinPresentacion',
              'financiacionUE', 'enlaceLicitacion', 'esPlataformaAgregada',
            ]),
          ),
        );

        // Resultados que entraron solo por CPV: el CPV principal debe ser de la temática
        const filtroCpv = { permitidos: config.busqueda.cpvPrincipalPermitido, excluidos: config.busqueda.cpvPrincipalExcluido };
        if (fila.relevancia === 'CPV' && !cpvPrincipalEnTematica(detalle.cpv, filtroCpv)) {
          res.descartadas.push({ ...pickBasicos(exp), motivo: `Sin palabras clave y CPV principal fuera de la temática (${(detalle.cpv || '').slice(0, 60)})` });
          continue;
        }
        // Filtro de importe con el dato de la ficha
        const imp = parsearImporte(detalle.presupuestoSinImpuestos);
        if (imp != null && imp >= importeMax) {
          res.descartadas.push({ ...pickBasicos(exp), motivo: `Presupuesto sin IVA ${detalle.presupuestoSinImpuestos} € ≥ ${importeMax} €` });
          continue;
        }
        // Filtro de fecha: primer anuncio de licitación
        const anuncios = fechasAnuncioLicitacion(detalle);
        exp.fechaPrimerAnuncio = anuncios[0] || null;
        exp.fechasAnuncio = anuncios;
        if (criterioFecha === 'primer-anuncio' && exp.fechaPrimerAnuncio !== fechaTxt) {
          const motivo = anuncios.length
            ? `Primer anuncio de licitación el ${anuncios[0]} (no ${fechaTxt}); ese día hubo otra publicación`
            : `Sin anuncio de licitación en la ficha (estado: ${detalle.estado || '—'})`;
          res.descartadas.push({ ...pickBasicos(exp), motivo });
          log.info(`  descartado: ${motivo}`);
          continue;
        }

        let carpeta = sanitizarNombre(fila.expediente, 80);
        if (carpetasUsadas.has(carpeta) && carpetasUsadas.get(carpeta) !== fila.clave) carpeta = `${carpeta}__${hashCorto(fila.clave)}`;
        carpetasUsadas.set(carpeta, fila.clave);
        const dirExp = asegurarDir(path.join(dirExpedientes, carpeta));
        exp.carpeta = path.relative(dirSalida, dirExp);
        escribirJson(path.join(dirExp, 'ficha.json'), { ...fila, detalle });

        if (args.descargas !== false) {
          const docs = await localizarPliegos(ctx, detalle);
          if (!docs.length) {
            const externo = detalle.esPlataformaAgregada && detalle.enlaceLicitacion;
            log.incidencia(
              `Expediente ${fila.expediente}`,
              externo
                ? `La plataforma de origen no publica los pliegos en PLACSP; consultar en ${detalle.enlaceLicitacion}`
                : 'No se localizaron PCAP/PPT en la ficha',
            );
          }
          exp.documentos = await descargarDocumentos(ctx, docs, dirExp, fila.expediente);
          exp.analisis = await analizarExpediente(dirExp, exp.documentos, { ...detalle, importe: fila.importe });
          exp.pcap = exp.analisis.tienePCAP;
          exp.ppt = exp.analisis.tienePPT;
          escribirJson(path.join(dirExp, 'analisis.json'), exp.analisis);
        }
      } catch (err) {
        exp.error = err.message.split('\n')[0];
        log.incidencia(`Expediente ${fila.expediente}`, `Proceso fallido: ${exp.error}`);
      }
      res.expedientes.push(exp);
      escribirJson(rutaResultados, res); // guardado incremental
    }
    await ctx.close();
  } finally {
    await browser.close().catch(() => {});
  }

  /* 5. Estadísticas e informes ---------------------------------------------- */
  res.expedientes.sort((a, b) => (a.fechaFinPresentacion || '').localeCompare(b.fechaFinPresentacion || '') || a.expediente.localeCompare(b.expediente));
  const porCategoria = {};
  res.expedientes.forEach((e) => (e.categorias.length ? e.categorias : ['Solo por CPV']).forEach((c) => (porCategoria[c] = (porCategoria[c] || 0) + 1)));
  res.estadisticas = {
    unicos: todos.length,
    tematica: tematicas.length,
    seleccionadas: res.expedientes.length,
    descartadas: res.descartadas.length,
    conPCAP: res.expedientes.filter((e) => e.pcap).length,
    conPPT: res.expedientes.filter((e) => e.ppt).length,
    documentos: res.expedientes.reduce((n, e) => n + (e.documentos || []).filter((x) => x.ok).length, 0),
    porCategoria,
  };
  res.incidencias = log.incidencias();
  escribirJson(rutaResultados, res);
  const { rutaMd, rutaXlsx } = await exportar(res, dirSalida);
  log.info(`Informe Markdown: ${rutaMd}`);
  log.info(`Informe Excel:    ${rutaXlsx}`);
  log.info(`Resumen: ${JSON.stringify(res.estadisticas)}`);
  await log.cerrar();
}

function pick(obj, claves) {
  return Object.fromEntries(claves.filter((k) => obj[k] !== undefined).map((k) => [k, obj[k]]));
}
function stripVacios(obj) {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== '' && v != null));
}
function pickBasicos(f) {
  return pick(f, ['expediente', 'objeto', 'organo', 'importe', 'presupuestoSinImpuestos', 'estado', 'url', 'relevancia', 'coincidencias', 'fechaPrimerAnuncio']);
}

main().catch(async (err) => {
  log.error(`Error fatal: ${err.stack || err.message}`);
  await log.cerrar();
  process.exit(1);
});
