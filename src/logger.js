'use strict';
/** Registro a consola y a fichero (output/<fecha>/logs/scrape-<timestamp>.log). */
const fs = require('fs');
const path = require('path');

let stream = null;
const incidencias = [];

function iniciar(dirLogs) {
  fs.mkdirSync(dirLogs, { recursive: true });
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const ruta = path.join(dirLogs, `scrape-${ts}.log`);
  stream = fs.createWriteStream(ruta, { flags: 'a' });
  return ruta;
}

function escribir(nivel, msg, extra) {
  const linea = `${new Date().toISOString()} [${nivel}] ${msg}${extra ? ` ${typeof extra === 'string' ? extra : JSON.stringify(extra)}` : ''}`;
  (nivel === 'ERROR' ? console.error : console.log)(linea);
  if (stream) stream.write(`${linea}\n`);
}

module.exports = {
  iniciar,
  info: (m, e) => escribir('INFO', m, e),
  debug: (m, e) => process.env.DEBUG && escribir('DEBUG', m, e),
  warn: (m, e) => escribir('WARN', m, e),
  error: (m, e) => escribir('ERROR', m, e),
  /** Incidencia que además se incluye en el informe final. */
  incidencia(contexto, mensaje) {
    incidencias.push({ fecha: new Date().toISOString(), contexto, mensaje });
    escribir('WARN', `[${contexto}] ${mensaje}`);
  },
  incidencias: () => incidencias.slice(),
  cerrar: () => new Promise((r) => (stream ? stream.end(r) : r())),
};
