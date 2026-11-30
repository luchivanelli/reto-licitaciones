'use strict';
/**
 * Análisis de los pliegos (PCAP / PPT) para construir los 4 bloques del informe:
 *
 *  1. Qué piden      objeto y trabajos (3-4 líneas).
 *  2. Cuánto pagan   importe sin/con IVA, duración, prórrogas y forma de pago.
 *  3. Baremo         criterio | puntos | cómo se calcula, fórmula del precio y anormalidad.
 *  4. Cierre         fecha y hora exacta y dónde se presenta.
 *
 * Extracción determinista (expresiones regulares + detección de secciones por sus títulos), con
 * soporte de castellano y catalán (y términos básicos en gallego). Cada dato guarda su procedencia
 * (fichero y página) para poder verificarlo en el pliego.
 */
const fs = require('fs');
const path = require('path');
const pdfParse = require('pdf-parse');
const log = require('./logger');
const { normalizar, parsearImporte } = require('./utils');

const VERSION_ANALISIS = 4;

/* ===================================== Texto ====================================== */

function renderPagina(pageData) {
  return pageData.getTextContent({ normalizeWhitespace: false, disableCombineTextItems: false }).then((tc) => {
    let ultimaY;
    let texto = '';
    for (const item of tc.items) {
      const y = item.transform[5];
      texto += ultimaY === undefined || Math.abs(ultimaY - y) < 1 ? item.str : `\n${item.str}`;
      ultimaY = y;
    }
    const num = pageData.pageNumber || (pageData.pageIndex ?? 0) + 1;
    return `\n[[PAGINA ${num}]]\n${texto}`;
  });
}

async function extraerTextoPdf(ruta) {
  const buffer = fs.readFileSync(ruta);
  // pdf.js escribe avisos de fuentes por consola ("TT: undefined function"); se silencian.
  const { log: l, warn: w } = console;
  console.log = () => {};
  console.warn = () => {};
  try {
    const r = await pdfParse(buffer, { pagerender: renderPagina });
    return { texto: r.text, paginas: r.numpages };
  } finally {
    console.log = l;
    console.warn = w;
  }
}

/** Líneas con su página, sin vacías ni entradas de índice ("5. OBJETO ........ 3"). */
function prepararLineas(texto) {
  const lineas = [];
  let pagina = 1;
  for (const bruta of texto.split(/\r?\n/)) {
    const mp = bruta.match(/^\[\[PAGINA (\d+)\]\]$/);
    if (mp) {
      pagina = Number(mp[1]);
      continue;
    }
    const t = bruta.replace(/\s+/g, ' ').trim();
    if (!t) continue;
    if (/(\.\s?){5,}\s*\d*\s*$/.test(t) || /…{2,}/.test(t) || /_{6,}/.test(t)) continue;
    // Entradas de índice sin puntos guía: "1.3. PLAZO DE DURACIÓN DEL CONTRATO.  3"
    if (/^(\d+(\.\d+)*\.?\s+)?[^a-z]{4,}?\s+\d{1,3}$/.test(t) && ratioMayusculas(t) > 0.7) continue;
    lineas.push({ t, pagina });
  }
  return lineas;
}

// Puntuación de un criterio: "hasta 60 puntos", "fins a 20 punts", "40%", "máximo 10 ptos."
const PUNTOS_SRC =
  '(?:hasta\\s+(?:un\\s+)?(?:m[aá]ximo\\s+(?:de\\s+)?)?|fins\\s+a\\s+(?:un\\s+m[aà]xim\\s+de\\s+)?|m[aáà]xim[oa]?\\s+(?:de\\s+)?)?(\\d{1,3}(?:[.,]\\d{1,2})?)\\s*(puntos?|punts?|ptos?\\.?|pts\\.?|%)(?![A-Za-zÁÉÍÓÚáéíóú])';
const RE_PUNTOS = new RegExp(PUNTOS_SRC, 'i');

const ratioMayusculas = (s) => {
  const letras = s.replace(/[^A-Za-zÁÉÍÓÚÑÜÀÈÒÇáéíóúñüàèòç]/g, '');
  return letras.length ? letras.replace(/[^A-ZÁÉÍÓÚÑÜÀÈÒÇ]/g, '').length / letras.length : 0;
};

const RE_NUMERACION =
  /^(?:(?:cl[aáà]usula|art[ií]culo|article|ap[aá]rtado|apartat|anexo|annex|cap[ií]tulo|t[ií]tulo)\s+)?((?:\d{1,2}|[IVXL]{1,5}|[A-Z])(?:\.\d{1,2}){0,4})(?:\s*[.)\-–:º]\s*|\s+)(.{3,})$/;

/** Nivel de título de una línea: 1..5 numerados, 9 = mayúsculas sin numerar, 0 = no es título. */
function nivelTitulo(t) {
  if (t.length > 130 || RE_PUNTOS.test(t)) return 0;
  const m = t.match(RE_NUMERACION);
  if (m && /^[A-ZÁÉÍÓÚÑÀÈÒÇ"“«(]/.test(m[2]) && m[2].length < 110) {
    const esLetra = /^[A-Z]$/.test(m[1]);
    const pareceTitulo = ratioMayusculas(m[2]) > 0.6 || (!esLetra && m[2].length < 60 && !/[,;.]$/.test(m[2]) && !/\d{2,}/.test(m[2]));
    if (pareceTitulo) return m[1].split('.').filter(Boolean).length;
  }
  if (/^(cl[aáà]usula|anexo|annex|cap[ií]tulo)\s+[\dIVXL]+/i.test(t)) return 1;
  if (t.length < 100 && ratioMayusculas(t) > 0.85 && /[A-ZÁÉÍÓÚÑ]{4}/.test(t)) return 9;
  return 0;
}

/**
 * Localiza una sección por el texto de su título y devuelve su contenido.
 * op: max (caracteres), soloTitulos, puntuar(texto, lineas) -> número para elegir entre candidatas.
 */
function seccion(lineas, patrones, { max = 1500, soloTitulos = false, puntuar = null } = {}) {
  const candidatas = [];
  for (let i = 0; i < lineas.length; i++) {
    const { t } = lineas[i];
    const posiciones = patrones.map((p) => t.search(p)).filter((x) => x >= 0);
    if (!posiciones.length) continue;
    const nivel = nivelTitulo(t);
    if (soloTitulos && !nivel) continue;
    candidatas.push({ i, nivel, pos: Math.min(...posiciones) });
  }
  // Preferencia: títulos numerados > títulos en mayúsculas > menciones en el texto
  const rango = (c) => (c.nivel >= 1 && c.nivel <= 5 ? 0 : c.nivel === 9 ? 1 : 2);
  candidatas.sort((a, b) => rango(a) - rango(b) || a.i - b.i);

  let mejor = null;
  for (const c of candidatas.slice(0, 40)) {
    const primera = c.nivel ? lineas[c.i].t : lineas[c.i].t.slice(c.pos);
    const contenido = [{ t: primera, pagina: lineas[c.i].pagina }];
    let largo = primera.length;
    for (let j = c.i + 1; j < lineas.length && largo < max; j++) {
      const n = nivelTitulo(lineas[j].t);
      if (n && largo > 80 && (c.nivel ? n <= c.nivel : n < 9)) break;
      contenido.push(lineas[j]);
      largo += lineas[j].t.length + 1;
    }
    const texto = contenido.map((l) => l.t).join(' ').slice(0, max);
    const res = { titulo: lineas[c.i].t, texto, lineas: contenido, pagina: lineas[c.i].pagina };
    if (!puntuar) return res;
    res.puntuacion = puntuar(texto, contenido);
    if (!mejor || res.puntuacion > mejor.puntuacion) mejor = res;
  }
  return mejor;
}

function frases(texto) {
  return texto
    .replace(/\s+/g, ' ')
    .split(/(?<=[.;])\s+(?=[A-ZÁÉÍÓÚÑÀÈÒÇ¿"“(•\-–]|\d+[.)]\s)/)
    .map((s) => s.trim())
    .filter((s) => s.length > 3);
}

const recortar = (s, n) => (s && s.length > n ? `${s.slice(0, n - 1).replace(/\s+\S*$/, '')}…` : s || '');
const fuenteDe = (doc, pagina) => (doc ? `${doc.archivo}, p. ${pagina}` : null);

function ordenarDocs(docs, tipos) {
  const rango = (d) => {
    const i = tipos.findIndex((t) => d.tipo.includes(t));
    return i === -1 ? tipos.length : i;
  };
  return docs.filter((d) => d.lineas?.length).sort((a, b) => rango(a) - rango(b));
}

/** Todas las apariciones de un patrón, con fragmento desde la coincidencia. */
function coincidencias(docs, patron, ventana = 350, tipos = ['PCAP', 'PPT']) {
  const out = [];
  for (const d of ordenarDocs(docs, tipos)) {
    d.lineas.forEach((l, i) => {
      const pos = l.t.search(patron);
      if (pos < 0) return;
      let frag = l.t.slice(pos);
      for (let j = i + 1; j < d.lineas.length && frag.length < ventana; j++) frag += ` ${d.lineas[j].t}`;
      out.push({ frag: frag.slice(0, ventana), doc: d, pagina: l.pagina });
    });
  }
  return out;
}

/* ================================= Bloque 1: qué piden ================================= */

const RE_VINETA = /^([•·▪●○■►✓\-–*]|[a-zA-Z]\)|\d{1,2}[.)](?!\d)|[ivx]{1,4}\))\s*/;
const RE_BOILERPLATE_OBJETO =
  /(pactos\s+y\s+condiciones|aspectos\s+jur[ií]dicos|que\s+han\s+de\s+regir|que\s+regir[aá]n|cuadro\s+(resumen|de\s+caracter[ií]sticas)|quadre\s+de\s+caracter[ií]stiques|a\s+que\s+se\s+refiere\s+el\s+apartado|establecer\s+las\s+(condiciones|prescripciones)\s+t[eé]cnicas\s+(m[ií]nimas\s+)?que)/i;
const RE_TITULO_OBJETO = /\b(objeto|objecte|obxecto)\b/i;
const RE_TITULO_TRABAJOS =
  /alcance|abast|descripci[oó]n?\s+(de\s+|dels?\s+)?(los\s+)?(trabajos|treballs|servicios|serveis|prestaciones|suministros?|subministraments?)|trabajos\s+a\s+(realizar|desarrollar)|treballs\s+a\s+realitzar|servicios\s+(a\s+prestar|incluidos|requeridos)|serveis\s+a\s+prestar|tareas|tasques|funcionalidades|funcionalitats|requisitos\s+(funcionales|t[eé]cnicos)|requeriments|prestaciones\s+del\s+contrato|actuaciones\s+a\s+realizar/i;

/** Proporción de palabras (>3 letras) de "a" presentes en "b". */
function similitud(a, b) {
  const pa = normalizar(a).split(/[^a-z0-9]+/).filter((w) => w.length > 3);
  const pb = new Set(normalizar(b).split(/[^a-z0-9]+/));
  return pa.length ? pa.filter((w) => pb.has(w)).length / pa.length : 1;
}

function bloqueQuePiden(docs, objetoPortal) {
  let objeto = null;
  let trabajos = null;

  for (const d of ordenarDocs(docs, ['PPT', 'PCAP'])) {
    if (!objeto) {
      const s = seccion(d.lineas, [RE_TITULO_OBJETO], { max: 1400, soloTitulos: true, puntuar: (t) => (RE_BOILERPLATE_OBJETO.test(t.slice(0, 300)) ? 0 : 1) + (t.length > 150 ? 1 : 0) });
      if (s) {
        const cuerpo = s.texto.slice(s.titulo.length).trim();
        const fr = frases(cuerpo).filter((f) => !RE_BOILERPLATE_OBJETO.test(f) && f.length > 25);
        if (fr.length) objeto = { texto: recortar(fr.slice(0, 2).join(' '), 420), fuente: fuenteDe(d, s.pagina) };
      }
    }
    if (!trabajos && d.tipo.includes('PPT')) {
      const s = seccion(d.lineas, [RE_TITULO_TRABAJOS], {
        max: 2500,
        soloTitulos: true,
        puntuar: (t, ls) => ls.filter((l) => RE_VINETA.test(l.t)).length + (t.length > 200 ? 1 : 0),
      });
      if (s) {
        const vinetas = s.lineas
          .slice(1)
          .filter((l) => RE_VINETA.test(l.t) && !/\bS\.\s?[AL]\.?|\bS\.A\.U\b/.test(l.t))
          .map((l) => recortar(l.t.replace(RE_VINETA, '').replace(/[.;:,]$/, ''), 110))
          .filter((v) => v.length > 8);
        const texto =
          vinetas.length >= 2
            ? vinetas.slice(0, 5).join('; ')
            : recortar(frases(s.texto.slice(s.titulo.length)).filter((f) => f.length > 25).slice(0, 2).join(' '), 380);
        if (texto) trabajos = { texto: recortar(texto, 450), fuente: fuenteDe(d, s.pagina) };
      }
    }
  }
  // Línea 1: título oficial (ficha); línea 2: detalle del objeto en el pliego si aporta algo;
  // línea 3: trabajos.
  const lineas = [objetoPortal || objeto?.texto || '—'];
  if (objeto && objetoPortal && similitud(objeto.texto, objetoPortal) < 0.6) lineas.push(recortar(objeto.texto, 320));
  if (trabajos && similitud(trabajos.texto, lineas.join(' ')) < 0.6) lineas.push(`Trabajos: ${trabajos.texto}`);
  return {
    texto: lineas.join('\n'),
    objeto: objeto?.texto || objetoPortal || null,
    trabajos: trabajos?.texto || null,
    fuentes: [objeto?.fuente || 'Ficha PLACSP (objeto)', trabajos?.fuente].filter(Boolean),
  };
}

/* ================================ Bloque 2: cuánto pagan ================================ */

const NUM_TEXTO =
  '\\d{1,3}|un|una|dos|tres|cuatro|quatre|cinco|cinc|seis|sis|siete|set|ocho|vuit|nueve|nou|diez|deu|once|onze|doce|dotze|quince|quinze|dieciocho|divuit|veinticuatro|vint-i-quatre|treinta|trenta|treinta y seis|trenta-sis|cuarenta y ocho';
const RE_DURACION = new RegExp(
  `\\b(${NUM_TEXTO})\\s*(?:\\(\\s*\\d+\\s*\\)\\s*)?(mes(?:es|os)?|años?|anys?|anualidad(?:es)?|anualitats?|d[ií]as(?:\\s+(?:naturales|h[aá]biles))?|dies(?:\\s+(?:naturals|h[aà]bils))?|semanas|setmanes)\\b`,
  'i',
);
const RE_RANGO_FECHAS = /(?:del?|des\s+del?)\s+(\d{1,2}\/\d{1,2}\/\d{4})\s+(?:al?|fins\s+al?)\s+(\d{1,2}\/\d{1,2}\/\d{4})/i;
const RE_DINERO = /\b\d{1,3}(?:\.\d{3})*,\d{2}\b|\b\d{1,3}(?:\.\d{3})+\b(?=\s*(?:€|euros?|eur\b))/gi;

function importeConIva(docs, sinIva) {
  if (!sinIva) return null;
  const tipos = [
    [0.21, 'IVA 21 %'],
    [0.1, 'IVA 10 %'],
    [0.04, 'IVA 4 %'],
    [0.07, 'IGIC 7 %'],
  ];
  for (const d of ordenarDocs(docs, ['PCAP', 'PPT'])) {
    for (const l of d.lineas) {
      for (const m of l.t.match(RE_DINERO) || []) {
        const v = parsearImporte(m);
        for (const [tipo, etiqueta] of tipos) {
          if (Math.abs(v - sinIva * (1 + tipo)) <= 1.5) {
            return { valor: v, impuesto: etiqueta, cuota: Math.round((v - sinIva) * 100) / 100, origen: 'pliego', fuente: fuenteDe(d, l.pagina) };
          }
        }
      }
    }
  }
  const exento = coincidencias(docs, /exent[oa]s?\s+de(l)?\s+(iva|igic)|exempt\w*\s+d['’]\s*iva|no\s+sujet[oa]\s+(a|al)\s+(iva|igic)/i, 200, ['PCAP'])[0];
  if (exento) return { valor: sinIva, impuesto: 'Exento / no sujeto', cuota: 0, origen: 'pliego', fuente: fuenteDe(exento.doc, exento.pagina) };
  const v = Math.round(sinIva * 121) / 100;
  return { valor: v, impuesto: 'IVA 21 % (calculado: el total con IVA no figura en el pliego)', cuota: Math.round((v - sinIva) * 100) / 100, origen: 'calculado', fuente: null };
}

function duracion(docs) {
  const hits = coincidencias(
    docs,
    /plazo\s+(?:total\s+)?(?:de\s+)?(?:ejecuci[oó]n|duraci[oó]n)|duraci[oó]n\s+(?:del\s+contrato|de\s+los\s+trabajos|del\s+servicio|total|do\s+contrato)|plazo\s+de\s+(?:vigencia|entrega)|vigencia\s+del\s+contrato|termini\s+d['’]\s*(?:execuci[oó]|durada|lliurament)|durada\s+(?:del\s+contracte|total)|^durada\b|prazo\s+de\s+execuci[oó]n/i,
    320,
  );
  for (const h of hits) {
    const r = h.frag.match(RE_RANGO_FECHAS);
    if (r) return { valor: `Del ${r[1]} al ${r[2]}`, extracto: recortar(h.frag, 260), fuente: fuenteDe(h.doc, h.pagina) };
    const m = h.frag.slice(0, 220).match(RE_DURACION);
    if (m) return { valor: m[0], extracto: recortar(h.frag, 260), fuente: fuenteDe(h.doc, h.pagina) };
  }
  return hits[0] ? { valor: 'Ver extracto', extracto: recortar(hits[0].frag, 260), fuente: fuenteDe(hits[0].doc, hits[0].pagina) } : null;
}

const RE_PRORROGA = /(?<![A-Za-záéíóúàèòç])(pr[oóò]rroga|prorrogable|prorrogarse|prorrogar|prorrogat)/i;
const RE_SIN_PRORROGA =
  /(no\s+(?:se\s+|es\s+)?(?:prev[eé]u?n?|admit\w*|contempl\w*|proced\w*|cab\w*|habr[aá]|hi\s+haur[aà]|podr[aá]\s+(?:ser\s+)?prorrog\w*|ser[aá]\s+prorrogable|[eé]s\s+prorrogable)[^.]{0,40}pr[oóò]rrogu?e?s?|sin\s+(?:posibilidad\s+de\s+)?pr[oó]rrogas?|sense\s+pr[oò]rrogu?e?s?|no\s+prorrogable|pr[oóò]rrogu?e?s?\s*(?:prevista|prevista)?s?\s*[:.\-]?\s*(?:no\b|no\s+procede|no\s+se\s+prev|no\s+es\s+preveu)|admite\s+pr[oó]rroga\s*[:.]?\s*no\b)/i;

function prorrogas(docs) {
  const hits = coincidencias(docs, RE_PRORROGA, 320, ['PCAP', 'PPT']);
  for (const h of hits) {
    const inicio = h.frag.slice(0, 220);
    if (RE_SIN_PRORROGA.test(inicio)) return { valor: 'No', extracto: recortar(h.frag, 240), fuente: fuenteDe(h.doc, h.pagina) };
    const m = inicio.match(RE_DURACION);
    if (m && /(prorrog|pr[oóò]rroga)/i.test(inicio.slice(0, m.index))) {
      return { valor: `Sí, ${m[0]}`, extracto: recortar(h.frag, 240), fuente: fuenteDe(h.doc, h.pagina) };
    }
  }
  return hits[0] ? { valor: 'Ver extracto', extracto: recortar(hits[0].frag, 240), fuente: fuenteDe(hits[0].doc, hits[0].pagina) } : null;
}

function formaDePago(docs) {
  const hits = coincidencias(
    docs,
    /forma\s+de\s+pag(o|ament|amento)|r[eéè]gimen?\s+de\s+pag(os?|ament)|abono\s+del\s+precio|pago\s+del\s+precio|pagament\s+del\s+preu|abonos?\s+a\s+cuenta|facturaci[oó]n?|periodicidad\s+(del\s+)?pago/i,
    380,
    ['PCAP', 'PPT'],
  );
  const claves = [
    [/mensual/i, 'mensual'],
    [/trimestral/i, 'trimestral'],
    [/semestral/i, 'semestral'],
    [/\banual/i, 'anual'],
    [/(un\s+[uú]nico\s+pag|pago\s+[uú]nico|un\s+[uú]nic\s+pagament|pagament\s+[uú]nic|una\s+sola\s+vez|a\s+la\s+finalitzaci[oó]|a\s+la\s+finalizaci[oó]n|una\s+vez\s+(finalizad|realizad|entregad|ejecutad|recibid)|un\s+cop\s+(finalitzat|lliurat))/i, 'pago único a la entrega/finalización'],
    [/hitos?|fites/i, 'por hitos'],
    [/certificaci[oó]n?(es|ns)?/i, 'contra certificación'],
    [/factura/i, 'contra factura'],
    [/\bface\b|punto\s+general\s+de\s+entrada|e\.?fact/i, 'factura electrónica'],
    [/30\s+d[ií]as|trenta\s+dies/i, 'a 30 días'],
  ];
  let mejor = null;
  for (const h of hits) {
    const etiquetas = claves.filter(([re]) => re.test(h.frag)).map(([, e]) => e);
    const puntos = etiquetas.length + (/forma\s+de\s+pag|r[eéè]gimen?\s+de\s+pag/i.test(h.frag.slice(0, 40)) ? 2 : 0);
    if (!mejor || puntos > mejor.puntos) mejor = { puntos, etiquetas, h };
  }
  if (!mejor) return null;
  return {
    valor: mejor.etiquetas.length ? [...new Set(mejor.etiquetas)].join(', ') : 'Ver extracto',
    extracto: recortar(mejor.h.frag, 300),
    fuente: fuenteDe(mejor.h.doc, mejor.h.pagina),
  };
}

function bloqueCuantoPagan(docs, detalle) {
  const sinIva = parsearImporte(detalle.presupuestoSinImpuestos || detalle.importe);
  return {
    sinIva,
    conIva: importeConIva(docs, sinIva),
    valorEstimado: parsearImporte(detalle.valorEstimado),
    duracion: duracion(docs),
    prorrogas: prorrogas(docs),
    formaPago: formaDePago(docs),
  };
}

/* ==================================== Bloque 3: baremo ==================================== */

const RE_TITULO_CRITERIOS =
  /criteri(?:o|os|s)?\s+(?:de\s+|d['’]\s*)?(?:adjudicaci[oó]n?|adxudicaci[oó]n|valoraci[oó]n?)|criterios\s+(?:evaluables|cuantificables|objetivos)|criteris\s+(?:avaluables|autom[aà]tics|quantificables)|baremo|ponderaci[oó]n\s+de\s+los\s+criterios/i;
const RE_ITEM = /(?:^|\s)(?:\d{1,2}(?:\.\d{1,2})*\s*[.)\-–]|[a-z]\)|[•·▪●\-–])\s*(?=[A-ZÁÉÍÓÚÀÈÒÇ])/g;
const RE_RUIDO_CRITERIO =
  /(umbral|llindar|sea\s+superior|sea\s+inferior|sigui\s+(superior|inferior)|unidades\s+porcentuales|unitats\s+percentuals|garant[ií]a|anormal|desproporcionad|temerari|penalidad|penalitat|penalitzaci|penaliz|incumpl|exclos[ae]s?|excluid[ao]s?|i\.v\.a|import\s+d['’]\s*adjudicaci|importe\s+de\s+adjudicaci|subcontrat|solvencia|solv[eè]ncia|volumen\s+(anual\s+)?de\s+negocio|revisi[oó]n\s+de\s+precios|retenci[oó]n|iva\s+aplicable|tipo\s+impositivo)/i;
const RE_CABECERA_TABLA = /^(?:(?:criterios?|criteris?|peso|ponderaci[oó]n|puntuaci[oó]n(?:\s+m[aá]xima)?|puntos|punts|factores|subcriterios?|%|descripci[oó]n)\s*)+/i;
const RE_GRUPO =
  /(\btotal\b|^(?:otros|altres)\s+criteri|^criteri\w*\s+(?:de\s+adjudicaci\w+\s+)?(?:autom|evaluab|avaluab|cuantific|quantific|sujet|subjecte|que\s+depend|dependents|juicio|judici|objetiv|objectiu|mediante|mitjan)|^sobre\s+(?:n[º.]?\s*)?\d|criteri\w*\s+(autom|avaluab|evaluab|cuantificab|quantificab)\w*\s*\(?\s*$|=)/i;
// Porcentajes que no son ponderaciones (IVA, costes, bajas...)
const RE_CONTEXTO_NO_PESO =
  /(\biva\b|i\.v\.a|igic|disponibilidad|disponibilitat|(inferior|superior)\s+en\s+m[eéaá]s|percentatge|porcentaje|costes?\s+(directos|indirectos)|costos\s+(directes|indirectes|indirectos)|benefici|gastos\s+generales|despeses|\bbaja\b|\bbaixa\b|descuento|retenci|unidades\s+porcentuales|unitats\s+percentuals|garant|penali)/i;
// Frases que describen el peso en lugar de nombrar el criterio ("Se considera que ... tiene un peso del")
const RE_FRASE_PESO = /(peso|ponderaci[oó]n|pes\b|se\s+valorar|es\s+valorar|se\s+considera|es\s+considera|puntuar|otorgar|atorgar|asignar|assignar|obtendr|obtindr|rebr[aà]|tindr[aà]|tendr[aá])/i;
// Escalas de valoración ("Excelente: 100", "Nivell Alt: 2") y fragmentos que no son criterios
const RE_ESCALA = /^(excelente|excel·lent|excellent|muy\s+buen[oa]|molt\s+bona?|buen[oa]|bona?|suficiente|insuficiente|aceptable|acceptable|adecuad[oa]|deficiente|regular|mal[oa]|nul[oa]|alto|medio|bajo|alt|mitj[aà]|baix|nivel+\s+\S+)\b/i;
const RE_FRAGMENTO = /^(la|el|els?|les?|los|las)\s+(m[aá]xim[ao]|millor|mejor|puntuaci|oferta\s+(m[eé]s|m[aá]s)|resta)/i;

function limpiarNombre(s) {
  return s
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[^\p{L}\p{N}(]+/u, '')
    .replace(/^[A-Z]\d{0,2}\s*[).]\s*/, '') // "B) Criteris…", "B1. Proposta…"
    .replace(RE_CABECERA_TABLA, '')
    .replace(/^[\s\d.)\-–:•·]+/, '')
    .replace(/[\s:–\-(,]+$/, '')
    .replace(/\b(hasta|fins\s+a|m[aáà]xim[oa]?|de|con|amb|un|una|se\s+valorar[aá]|es\s+valorar[aà])\s*$/i, '')
    .replace(/\s+(ponderaci[oó]n?|puntuaci[oó]n?(\s+m[aáà]xima)?|puntos|punts|peso|pes)$/i, '')
    .replace(/[\s:–\-(,]+$/, '')
    .trim();
}

/** Extrae filas criterio|puntos|cálculo de una sección (trabaja sobre el texto continuo). */
function filasBaremo(lineas) {
  let texto = '';
  const marcas = [];
  for (const l of lineas) {
    marcas.push([texto.length, l.pagina]);
    texto += `${l.t} `;
  }
  const paginaEn = (pos) => {
    let p = marcas[0]?.[1];
    for (const [i, pg] of marcas) {
      if (i > pos) break;
      p = pg;
    }
    return p;
  };
  const coinc = [...texto.matchAll(new RegExp(PUNTOS_SRC, 'gi'))].filter((m) => {
    const n = Number(m[1].replace(',', '.'));
    return n > 0 && n <= 100;
  });
  const items = [...texto.matchAll(RE_ITEM)].map((m) => ({ inicio: m.index, fin: m.index + m[0].length }));

  const filas = [];
  let finAnterior = 0;
  coinc.forEach((m, k) => {
    const segmento = texto.slice(finAnterior, m.index);
    const inicioSegmento = finAnterior;
    finAnterior = m.index + m[0].length;

    if (m[2] === '%') {
      const contexto = texto.slice(Math.max(0, m.index - 40), finAnterior + 25);
      if (RE_CONTEXTO_NO_PESO.test(contexto)) return;
    }

    // Nombre: desde el último elemento enumerado del segmento, o la última frase
    const ultimoItem = items.filter((p) => p.fin > inicioSegmento && p.fin < m.index).pop();
    let bruto = ultimoItem ? texto.slice(ultimoItem.fin, m.index) : segmento.split(/[.:;](?=\s)/).pop();
    if (!bruto || bruto.trim().length < 3) bruto = segmento;
    if (RE_GRUPO.test(bruto.trim())) return;
    let nombre = limpiarNombre(bruto);
    if (nombre.length > 150) {
      const corto = limpiarNombre(nombre.split(/[.:;](?=\s)/).pop());
      nombre = corto.length >= 4 ? corto : recortar(nombre, 150);
    }
    // "Oferta económica. Se considera que ... tiene un peso del 100%": el nombre es el fragmento previo
    if (nombre.length > 45 && RE_FRASE_PESO.test(nombre)) {
      const previo = segmento
        .replace(/\[[^\]]*\]/g, ' ')
        .replace(/\([^)]*\)/g, ' ')
        .split(/[.:;](?=\s)/)
        .map((f) => limpiarNombre(f))
        .filter((f) => f.length >= 3 && f.length <= 80 && !RE_FRASE_PESO.test(f) && !RE_GRUPO.test(f) && !/[\[\]]/.test(f))
        .pop();
      if (previo) nombre = previo;
    }
    if (nombre.length < 3 || RE_GRUPO.test(nombre) || RE_RUIDO_CRITERIO.test(nombre)) return;
    // Los criterios empiezan por mayúscula; lo demás son fragmentos ("de los", "dies o menys", "o el")
    if (!/^[\p{Lu}(¿"“]/u.test(nombre) || RE_FRAGMENTO.test(nombre)) return;
    if (RE_ESCALA.test(nombre.replace(/^([A-Z]?\d+[\s.]*)+/, '').trim())) return;
    // Un criterio cuyo nombre es la fórmula y vale 100 es el precio (criterio único)
    if (/^f[oó]rmula/i.test(nombre) && Number(m[1].replace(',', '.')) === 100) nombre = 'Precio (criterio único)';
    if (m[2] === '%' && !Number.isInteger(Number(m[1].replace(',', '.'))) && Number(m[1].replace(',', '.')) > 50) return;
    // Frase que describe el criterio anterior con los mismos puntos ("La oferta con mayor baja obtendrá 20 puntos")
    const ultima = filas[filas.length - 1];
    if (ultima && ultima.puntos === Number(m[1].replace(',', '.')) && RE_FRASE_PESO.test(nombre)) return;

    // Cálculo: tras la puntuación hasta el siguiente elemento enumerado o la siguiente puntuación
    const sigItem = items.find((p) => p.inicio >= finAnterior);
    const siguiente = Math.min(coinc[k + 1]?.index ?? Infinity, sigItem ? sigItem.inicio : Infinity, finAnterior + 450);
    const calculo = texto
      .slice(finAnterior, siguiente)
      .replace(/^[\s:.)\-–,]+/, '')
      .replace(/\s*(criteri[os]?\s+[A-Z]\d|[A-Z]\)\s+criteri).*$/i, '') // no arrastrar el siguiente criterio
      .trim();

    filas.push({
      criterio: recortar(nombre, 150),
      puntos: Number(m[1].replace(',', '.')),
      unidad: m[2] === '%' ? '%' : 'puntos',
      calculo: recortar(calculo, 420),
      pagina: paginaEn(m.index),
    });
  });

  // Sin duplicados: mismas palabras (sin números ni repeticiones) y mismos puntos
  const vistos = new Set();
  const unicas = filas.filter((f) => {
    const palabras = [...new Set(normalizar(f.criterio).split(/[^a-z]+/).filter((w) => w.length > 2))].sort().join(' ');
    const k = `${palabras.slice(0, 80)}|${f.puntos}`;
    if (vistos.has(k)) return false;
    vistos.add(k);
    return true;
  });
  // Si hay criterios en puntos y en %, los % suelen ser umbrales o escalas: se usa la unidad del primero
  const unidad = unicas[0]?.unidad;
  const mismaUnidad = unicas.some((f) => f.unidad !== unidad) ? unicas.filter((f) => f.unidad === unidad) : unicas;
  return ajustarA100(mismaUnidad);
}

const sumaPuntos = (filas) => Math.round(filas.reduce((n, f) => n + f.puntos, 0) * 100) / 100;

/**
 * Los criterios de un mismo nivel suman 100. Se recorren en orden y se descartan las filas que harían
 * superar 100 (subcriterios ya contados, escalas, ruido); se para al llegar exactamente a 100.
 * Si no se alcanza 100, se devuelven todas para revisión manual.
 */
function ajustarA100(filas) {
  const elegidas = [];
  let suma = 0;
  for (const f of filas) {
    if (suma + f.puntos > 100.5) continue;
    elegidas.push(f);
    suma += f.puntos;
    if (Math.abs(suma - 100) < 0.5) return elegidas;
  }
  return filas;
}

const esCriterioPrecio = (s) => /(precio|preu|pre[cç]o|oferta\s+econ[oó]mica|econ[oò]mic|import|baja|baixa)/i.test(s);

function formulaPrecio(lineas, { permitirTextual = true } = {}) {
  for (let i = 0; i < lineas.length; i++) {
    const t = lineas[i].t;
    const conIgual = /=/.test(t) && /(\bP\w{0,6}\b|puntuaci|oferta|\bO\w{0,5}\b|\bPL\b|precio|preu|import|baja|baixa|\bB\w{0,4}\b|\bVi\b|\bPi\b|\bPE\b)/i.test(t) && !/https?:|www\./i.test(t);
    const textual =
      permitirTextual &&
      (/(inversamente\s+proporcional|proporci[oó]n\s+inversa|regla\s+de\s+tres|proporcionalment|de\s+forma\s+proporcional)/i.test(t) ||
        /f[oó]rmula[^:]{0,70}:\s*$/i.test(t));
    if (!conIgual && !textual) continue;
    const desde = i > 0 && /[:]\s*$/.test(lineas[i - 1].t) && !textual ? i - 1 : i;
    let frag = '';
    for (let j = desde; j < lineas.length && j <= i + 7 && frag.length < 560; j++) frag += `${lineas[j].t} `;
    return { texto: recortar(frag.trim(), 560), pagina: lineas[i].pagina };
  }
  return null;
}

function anormalidad(docs) {
  const hits = coincidencias(
    docs,
    /(ofertas?|proposici[oó]n(es)?|valores?|ofertes|baixes|valors)\s+(?:presumptament\s+)?(anormalmente\s+baj|anormalment\s+baix|con\s+valores\s+anormales|amb\s+valors\s+anormals|anormal|desproporcionad)|baja\s+temeraria|bajas\s+temerarias|baixa\s+temer[aà]ria|presunci[oó]n?\s+d(e|')\s*anormalitat|presunci[oó]n\s+de\s+anormalidad|par[aàá]metros?\s+objectius|par[aá]metros\s+objetivos|anormalidad|anormalitat/i,
    650,
    ['PCAP'],
  );
  const concreta = hits.find((h) => /(\d+\s*(%|unidades\s+porcentuales|unitats\s+percentuals|por\s+ciento|per\s+cent|puntos\s+porcentuales)|art[ií]cle?o?\s+85|RGLCAP|media\s+aritm[eé]tica|mitja(na)?\s+aritm[eè]tica)/i.test(h.frag));
  const h = concreta || hits[0];
  if (!h) return null;
  return { texto: recortar(h.frag, 650), fuente: fuenteDe(h.doc, h.pagina), concreto: Boolean(concreta) };
}

function bloqueBaremo(docs) {
  const noPPT = ordenarDocs(docs, ['PCAP']).filter((d) => d.tipo !== 'PPT');
  const candidatos = noPPT.length ? noPPT : ordenarDocs(docs, ['PCAP', 'PPT']);
  let mejor = null;
  for (const d of candidatos) {
    const s = seccion(d.lineas, [RE_TITULO_CRITERIOS], {
      max: 7000,
      // Los anexos con el modelo de oferta repiten los criterios sin baremo: se descartan.
      // Se prefiere la sección cuyos criterios suman 100.
      puntuar: (_t, ls) => {
        if (/(modelo?|model)\s+(de\s+|d['’]\s*)?(proposici|oferta)/i.test(ls[0].t)) return -1;
        const f = filasBaremo(ls);
        return f.length + (f.length && Math.abs(sumaPuntos(f) - 100) < 0.5 ? 20 : 0);
      },
    });
    if (!s) continue;
    const filas = s.puntuacion < 0 ? [] : filasBaremo(s.lineas);
    const p = filas.length + (filas.length && Math.abs(sumaPuntos(filas) - 100) < 0.5 ? 20 : 0);
    if (!mejor || p > mejor.p) mejor = { filas, s, d, p };
  }
  let filas = mejor?.filas.slice(0, 15) || [];
  const formula = mejor ? formulaPrecio(mejor.s.lineas) || formulaPrecio(mejor.d.lineas, { permitirTextual: false }) : null;

  // Criterio único de precio ("único criterio de adjudicación: precio más bajo")
  const textoPcap = mejor ? `${mejor.s.texto} ${mejor.d.lineas.slice(0, 400).map((l) => l.t).join(' ')}` : '';
  const unico = /[uú]nic[oa]?\s+criteri\w*[^.]{0,90}(precio|preu|econ[oòó]mic|oferta\s+m[aá]s\s+baja)|criteri\w*\s+[uú]nic\w*[^.]{0,40}(precio|preu)/i.test(textoPcap);
  if (unico && !filas.some((f) => esCriterioPrecio(f.criterio) && Math.abs(f.puntos - 100) < 0.5)) {
    filas = [{ criterio: 'Precio (criterio único)', puntos: 100, unidad: 'puntos', calculo: formula ? `Fórmula: ${recortar(formula.texto, 300)}` : 'Se adjudica a la oferta de precio más bajo', pagina: mejor.s.pagina }];
  }
  // Si el criterio de precio no explica su cálculo, se le asocia la fórmula del precio.
  filas = filas.map((f) => ({
    ...f,
    calculo: f.calculo.length < 25 && formula && esCriterioPrecio(f.criterio) ? `Fórmula: ${recortar(formula.texto, 300)}` : f.calculo || '—',
    fuente: fuenteDe(mejor.d, f.pagina),
  }));
  const total = Math.round(filas.reduce((n, f) => n + f.puntos, 0) * 100) / 100;
  return {
    filas,
    total,
    revisar: !filas.length || total < 99 || total > 101,
    formulaPrecio: formula ? { texto: formula.texto, fuente: fuenteDe(mejor.d, formula.pagina) } : null,
    anormalidad: anormalidad(docs),
    seccion: mejor ? { titulo: mejor.s.titulo, fuente: fuenteDe(mejor.d, mejor.s.pagina) } : null,
    // Sin tabla de puntos: texto de la sección (p. ej. remite al cuadro de características o es negociado)
    referencia: !filas.length && mejor ? recortar(mejor.s.texto, 500) : null,
  };
}

/* ==================================== Bloque 4: cierre ==================================== */

const LUGARES = [
  [/herramienta\s+de\s+preparaci[oó]n\s+y\s+presentaci[oó]n\s+de\s+ofertas/i, 'Electrónica en PLACSP (Herramienta de Preparación y Presentación de Ofertas)'],
  [/sobre\s+digital/i, 'Electrónica mediante Sobre Digital (Plataforma de Serveis de Contractació Pública de Catalunya)'],
  [/contratacion\.euskadi|licitaci[oó]n\s+electr[oó]nica\s+de\s+euskadi|kontratazio|plataforma\s+de\s+licitaci[oó]n\s+electr[oó]nica/i, 'Electrónica en la plataforma de licitación electrónica de Euskadi'],
  [/sirec|junta\s+de\s+andaluc[ií]a/i, 'Electrónica en el sistema de licitación de la Junta de Andalucía'],
  [/plataforma\s+de\s+contrataci[oó]n\s+del\s+(sector\s+p[uú]blico|estado)|contrataciondelestado\.es|placsp|plataforma\s+de\s+contractaci[oó]\s+del\s+sector\s+p[uú]blic/i, 'Electrónica en la Plataforma de Contratación del Sector Público'],
  [/vortal/i, 'Electrónica en VORTAL'],
  [/sede\s+electr[oó]nica|seu\s+electr[oò]nica/i, 'Sede electrónica del órgano de contratación'],
  [/registro\s+(general|electr[oó]nico)|registre\s+(general|electr[oò]nic)/i, 'Registro del órgano de contratación'],
];

function bloqueCierre(docs, detalle) {
  const hits = coincidencias(
    docs,
    /(presentaci[oó]n?\s+(de\s+|d['’]\s*)?(las\s+|les\s+)?(ofertas|ofertes|proposiciones|proposicions|plicas)|lugar\s+de\s+presentaci[oó]n|lloc\s+de\s+presentaci[oó]|las\s+(ofertas|proposiciones)\s+se\s+presentar[aá]n|les\s+(ofertes|proposicions)\s+s['’]\s*han\s+de\s+presentar|medio\s+de\s+presentaci[oó]n)/i,
    450,
    ['PCAP'],
  );
  let lugar = null;
  for (const h of hits) {
    const l = LUGARES.find(([re]) => re.test(h.frag));
    if (l) {
      lugar = { valor: l[1], extracto: recortar(h.frag, 320), fuente: fuenteDe(h.doc, h.pagina) };
      break;
    }
  }
  if (!lugar) {
    const enlace = detalle.enlaceLicitacion && !/contrataciondelestado\.es/.test(detalle.enlaceLicitacion) ? detalle.enlaceLicitacion : null;
    lugar = {
      valor: enlace
        ? `${detalle.metodoPresentacion || 'Ver'} — en la plataforma de origen: ${enlace}`
        : `${detalle.metodoPresentacion || 'Electrónica'} en la Plataforma de Contratación del Sector Público`,
      extracto: hits[0] ? recortar(hits[0].frag, 320) : null,
      fuente: hits[0] ? fuenteDe(hits[0].doc, hits[0].pagina) : 'Ficha PLACSP',
    };
  }
  // Fecha y hora: la ficha del portal es la fuente oficial; si falta, se busca en el pliego.
  let fecha = detalle.fechaFinPresentacion ? { valor: detalle.fechaFinPresentacion, fuente: 'Ficha PLACSP' } : null;
  if (!fecha) {
    const f = coincidencias(docs, /plazo\s+(de\s+)?presentaci[oó]n|fecha\s+l[ií]mite|termini\s+de\s+presentaci[oó]/i, 260, ['PCAP']).find((h) =>
      /\d{1,2}\s+de\s+[a-z]+\s+de\s+\d{4}|\d{1,2}\/\d{1,2}\/\d{4}/i.test(h.frag),
    );
    if (f) fecha = { valor: recortar(f.frag, 200), fuente: fuenteDe(f.doc, f.pagina) };
  }
  return { fecha, lugar, metodo: detalle.metodoPresentacion || null };
}

/* ================================== Orquestación ================================== */

function clasificarPorContenido(texto) {
  const inicio = normalizar(texto.slice(0, 6000));
  const pcap = /clausulas administrativas|condiciones administrativas|clausules administratives|cuadro de caracteristicas|quadre de caracteristiques|caratula/.test(inicio);
  const ppt = /prescripciones tecnicas|prescripcions tecniques|condiciones tecnicas|especificaciones tecnicas/.test(inicio);
  if (pcap && !ppt) return 'PCAP';
  if (ppt && !pcap) return 'PPT';
  if (pcap && ppt) {
    const a = inicio.search(/clausulas administrativas|condiciones administrativas|clausules administratives/);
    const b = inicio.search(/prescripciones tecnicas|condiciones tecnicas|prescripcions tecniques/);
    return a >= 0 && (b < 0 || a < b) ? 'PCAP' : 'PPT';
  }
  return null;
}

/**
 * @param {string} dirExpediente
 * @param {Array} documentos   resultado de descargarDocumentos
 * @param {object} detalle     datos de la ficha (objeto, importes, fecha de cierre...)
 */
async function analizarExpediente(dirExpediente, documentos, detalle) {
  const docs = [];
  for (const d of documentos.filter((x) => x.ok && x.archivo)) {
    const ruta = path.join(dirExpediente, d.archivo);
    const info = { archivo: d.archivo, tipoDeclarado: d.tipo, tipo: d.tipo, paginas: null, caracteres: 0, nota: null };
    if (path.extname(ruta).toLowerCase() !== '.pdf') {
      info.nota = 'Formato no PDF: no analizado';
      docs.push(info);
      continue;
    }
    try {
      const { texto, paginas } = await extraerTextoPdf(ruta);
      const limpio = texto.replace(/\[\[PAGINA \d+\]\]/g, '');
      info.paginas = paginas;
      info.caracteres = limpio.replace(/\s/g, '').length;
      if (info.caracteres < 200 || info.caracteres / Math.max(paginas, 1) < 400) {
        info.nota = 'Poco texto extraíble (PDF escaneado o con fuentes no extraíbles): requiere OCR / revisión manual';
      }
      if (d.tipo === 'PLIEGO' || d.tipo === 'PCAP+PPT') info.tipo = clasificarPorContenido(limpio) || d.tipo;
      info.lineas = prepararLineas(texto);
      fs.writeFileSync(ruta.replace(/\.pdf$/i, '.txt'), limpio, 'utf8');
    } catch (err) {
      info.nota = `Error al leer el PDF: ${err.message}`;
      log.incidencia(`Análisis ${path.basename(dirExpediente)}`, `${d.archivo}: ${err.message}`);
    }
    docs.push(info);
  }

  return {
    version: VERSION_ANALISIS,
    documentos: docs.map(({ lineas, ...resto }) => resto),
    tienePCAP: docs.some((a) => a.tipo.includes('PCAP') && a.caracteres > 200),
    tienePPT: docs.some((a) => a.tipo.includes('PPT') && a.caracteres > 200),
    quePiden: bloqueQuePiden(docs, detalle.objeto),
    cuantoPagan: bloqueCuantoPagan(docs, detalle),
    baremo: bloqueBaremo(docs),
    cierre: bloqueCierre(docs, detalle),
  };
}

module.exports = { analizarExpediente, clasificarPorContenido, VERSION_ANALISIS, _test: { prepararLineas, seccion, filasBaremo, nivelTitulo } };
