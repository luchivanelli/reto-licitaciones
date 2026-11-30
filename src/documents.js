'use strict';
/**
 * Localización y descarga de los pliegos (PCAP y PPT) de cada expediente.
 *
 * Origen de los documentos (comprobado en la web):
 *  1. Expedientes nativos: la fila "Pliego" / "Rectificación de Pliego" de "Anuncios y Documentos"
 *     enlaza a un documento HTML que contiene los enlaces "Pliego Cláusulas Administrativas" (PCAP)
 *     y "Pliego Prescripciones Técnicas" (PPT). Se usa el pliego más reciente que los contenga.
 *  2. Tabla "Otros documentos" (TableEx1_Aux): se clasifica por el nombre (respaldo).
 *  3. Plataformas agregadas: tabla "Pliegos" con el nombre de fichero y enlace a la plataforma de
 *     origen; se clasifica por el nombre y, si no es posible, se descarga como "PLIEGO" y el
 *     analizador lo clasifica por su contenido.
 */
const fs = require('fs');
const path = require('path');
const config = require('./config');
const log = require('./logger');
const { conReintentos } = require('./browser');
const { normalizar, sanitizarNombre, sha256, asegurarDir, leerJson, escribirJson, decodificarEntidades, fechaATimestamp } = require('./utils');

const RE_PCAP = /\b(pcap|pcag|pcae|pcapp|clausulas? administrativ\w*|clausules administrativ\w*|condiciones administrativ\w*|administrativas particulares|caratula|cuadro (resumen|de caracteristicas)|administrazio\w*|administratibo\w*)/;
const RE_PPT = /\b(ppt|pptp|prescripciones tecnicas|prescripcions tecniques|pliego tecnico|plec tecnic|condiciones tecnicas|especificaciones tecnicas|teknik\w*)\b/;

// Documentos que aparecen en la tabla "Pliegos" de plataformas agregadas pero no son pliegos.
const RE_NO_PLIEGO = /\b(acta|actes|anunci|anuncio|iragarki|resolucion|resolucio|ebazpen|decret|decreto|informe|txosten|contrat[oe]?|kontratu|memoria|adjudicaci|adjudicacio|esleipen|requeriment|requerimiento|certificad|certificat|deuc|dceu|declaracion responsable|declaracio responsable|modelo|model d|aclaracion|aclaracio|consultas?|respuestas?|formalizacion|formalitzacio|licitadores|licitadors)\b/;

/** Clasifica un documento por su nombre: 'PCAP', 'PPT', 'PCAP+PPT' o null. */
function clasificarPorNombre(nombre) {
  const sinExtPpt = String(nombre || '').replace(/\.pptx?$/i, '');
  const n = normalizar(sinExtPpt).replace(/[_\-.]+/g, ' ');
  const pcap = RE_PCAP.test(n);
  const ppt = RE_PPT.test(n);
  if (pcap && ppt) return 'PCAP+PPT';
  return pcap ? 'PCAP' : ppt ? 'PPT' : null;
}

/** Extrae <a href> y texto de un HTML. */
function extraerEnlaces(html) {
  const out = [];
  for (const m of html.matchAll(/<a\b[^>]*?href\s*=\s*"([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)) {
    out.push({
      url: decodificarEntidades(m[1]),
      texto: decodificarEntidades(m[2].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim(),
    });
  }
  return out;
}

async function obtenerTexto(ctx, url) {
  return conReintentos(
    async () => {
      const r = await ctx.request.get(url, { timeout: config.documentos.timeoutDescargaMs });
      if (!r.ok()) throw new Error(`HTTP ${r.status()}`);
      return r.text();
    },
    { etiqueta: `GET ${url.slice(0, 80)}` },
  );
}

/**
 * Determina qué documentos PCAP/PPT hay que descargar para un expediente.
 * @returns {Promise<Array<{tipo, nombre, url, origen}>>}
 */
async function localizarPliegos(ctx, detalle) {
  const docs = [];
  const encontrado = { PCAP: false, PPT: false };
  const anadir = (d) => {
    if (!docs.some((x) => x.url === d.url)) docs.push(d);
  };

  // 1. Documento "Pliego" de expedientes nativos (más reciente primero)
  const pliegos = (detalle.docsNativos || [])
    .filter((d) => /pliego/i.test(d.tipo) && d.enlaces.some((e) => e.formato === 'html'))
    .sort((a, b) => fechaATimestamp(b.fecha) - fechaATimestamp(a.fecha));

  for (const p of pliegos) {
    if (encontrado.PCAP && encontrado.PPT) break;
    let html;
    try {
      html = await obtenerTexto(ctx, p.enlaces.find((e) => e.formato === 'html').url);
    } catch (err) {
      log.incidencia(`Expediente ${detalle.expediente}`, `No se pudo leer el documento "${p.tipo}" (${p.fecha}): ${err.message}`);
      continue;
    }
    const enlaces = extraerEnlaces(html).filter((l) => /GetDocumentByIdServlet/i.test(l.url));
    for (const tipo of ['PCAP', 'PPT']) {
      if (encontrado[tipo]) continue;
      const deTipo = enlaces.filter((l) => clasificarPorNombre(l.texto) === tipo);
      if (deTipo.length) {
        encontrado[tipo] = true;
        deTipo.forEach((l) => anadir({ tipo, nombre: l.texto, url: l.url, origen: `${p.tipo} (${p.fecha})` }));
      }
    }
  }

  // 2. Otros documentos del expediente (respaldo)
  for (const g of (detalle.docsGenerales || []).filter((g) => g.url)) {
    const tipo = clasificarPorNombre(g.nombre);
    if (!tipo) continue;
    const tipos = tipo === 'PCAP+PPT' ? ['PCAP', 'PPT'] : [tipo];
    if (tipos.every((t) => encontrado[t])) continue;
    tipos.forEach((t) => (encontrado[t] = true));
    anadir({ tipo, nombre: g.nombre, url: g.url, origen: `Otros documentos (${g.fecha})` });
  }

  // 3. Plataformas agregadas: primero los clasificables por nombre...
  const agregados = (detalle.pliegosAgregados || []).filter((a) => a.url);
  const sinTipo = [];
  for (const a of agregados) {
    const tipo = clasificarPorNombre(a.nombre);
    if (!tipo) {
      sinTipo.push(a);
      continue;
    }
    (tipo === 'PCAP+PPT' ? ['PCAP', 'PPT'] : [tipo]).forEach((t) => (encontrado[t] = true));
    anadir({ tipo, nombre: a.nombre, url: a.url, origen: 'Pliegos de plataforma agregada' });
  }
  // ...y, solo si falta PCAP o PPT, los no clasificados que no son claramente otro tipo de documento
  // (el analizador los clasificará por su contenido).
  if (!(encontrado.PCAP && encontrado.PPT)) {
    sinTipo
      .filter((a) => !RE_NO_PLIEGO.test(normalizar(a.nombre).replace(/[_\-.]+/g, ' ')))
      .slice(0, config.documentos.maxPliegosSinClasificar)
      .forEach((a) => anadir({ tipo: 'PLIEGO', nombre: a.nombre, url: a.url, origen: 'Pliegos de plataforma agregada (sin clasificar)' }));
  }
  return docs;
}

function nombreDeContentDisposition(cd) {
  if (!cd) return null;
  const star = cd.match(/filename\*\s*=\s*[^']*''([^;]+)/i);
  if (star) return decodeURIComponent(star[1].replace(/"/g, ''));
  const m = cd.match(/filename\s*=\s*"?([^";]+)"?/i) || cd.match(/name\s*=\s*"?([^";]+)"?/i);
  if (!m) return null;
  // Algunos servidores envían UTF-8 interpretado como latin1
  try {
    const recod = Buffer.from(m[1], 'latin1').toString('utf8');
    return recod.includes('�') ? m[1] : recod;
  } catch {
    return m[1];
  }
}

function detectarExtension(buffer, contentType, nombre) {
  const cabecera = buffer.subarray(0, 1024).toString('latin1');
  if (cabecera.includes('%PDF')) return '.pdf';
  const extNombre = path.extname(nombre || '').toLowerCase();
  if (cabecera.startsWith('PK')) return ['.docx', '.xlsx', '.odt', '.zip'].includes(extNombre) ? extNombre : '.zip';
  if (cabecera.startsWith('\xD0\xCF\x11\xE0')) return extNombre || '.doc';
  if (/text\/html/i.test(contentType || '') || /^\s*<(!doctype|html)/i.test(cabecera)) return '.html';
  return extNombre || '.bin';
}

/**
 * Descarga los documentos en <dirExpediente>, evitando duplicados mediante un manifiesto
 * (documentos.json) indexado por URL. Las descargas ya presentes en disco se reutilizan.
 */
async function descargarDocumentos(ctx, docs, dirExpediente, etiquetaExp) {
  asegurarDir(dirExpediente);
  const rutaManifiesto = path.join(dirExpediente, 'documentos.json');
  const manifiesto = leerJson(rutaManifiesto, {});
  const resultado = [];

  for (const doc of docs) {
    const previo = manifiesto[doc.url];
    if (previo && fs.existsSync(path.join(dirExpediente, previo.archivo))) {
      log.info(`  = ${previo.archivo} (ya descargado)`);
      resultado.push({ ...doc, ...previo, reutilizado: true, ok: true });
      continue;
    }
    try {
      const r = await conReintentos(
        async () => {
          const resp = await ctx.request.get(doc.url, { timeout: config.documentos.timeoutDescargaMs, maxRedirects: 10 });
          if (!resp.ok()) throw new Error(`HTTP ${resp.status()}`);
          const body = await resp.body();
          if (!body.length) throw new Error('Respuesta vacía');
          return { body, headers: resp.headers() };
        },
        { etiqueta: `Descarga ${doc.tipo} ${etiquetaExp}` },
      );
      const nombreServidor = nombreDeContentDisposition(r.headers['content-disposition']);
      const ext = detectarExtension(r.body, r.headers['content-type'], nombreServidor || doc.nombre);
      if (ext === '.html') throw new Error('Se recibió una página HTML en lugar del documento (posible enlace a portal externo)');

      const base = sanitizarNombre(path.parse(nombreServidor || doc.nombre || 'documento').name, 100);
      let archivo = `${doc.tipo.replace('+', '_')}__${base}${ext}`;
      for (let i = 2; fs.existsSync(path.join(dirExpediente, archivo)); i++) {
        archivo = `${doc.tipo.replace('+', '_')}__${base}_${i}${ext}`;
      }
      fs.writeFileSync(path.join(dirExpediente, archivo), r.body);

      const entrada = {
        tipo: doc.tipo,
        nombre: doc.nombre,
        origen: doc.origen,
        url: doc.url,
        archivo,
        bytes: r.body.length,
        sha256: sha256(r.body),
        contentType: r.headers['content-type'] || null,
        descargadoEn: new Date().toISOString(),
      };
      manifiesto[doc.url] = entrada;
      escribirJson(rutaManifiesto, manifiesto);
      log.info(`  ↓ ${archivo} (${(r.body.length / 1024).toFixed(0)} KB)`);
      resultado.push({ ...entrada, ok: true });
    } catch (err) {
      log.incidencia(`Expediente ${etiquetaExp}`, `Descarga fallida de ${doc.tipo} "${doc.nombre}": ${err.message.split('\n')[0]}`);
      resultado.push({ ...doc, ok: false, error: err.message.split('\n')[0] });
    }
  }
  return resultado;
}

module.exports = { localizarPliegos, descargarDocumentos, clasificarPorNombre, extraerEnlaces };
