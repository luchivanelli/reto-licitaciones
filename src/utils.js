'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Minúsculas, sin tildes ni diacríticos, "l·l" -> "ll", espacios colapsados. */
function normalizar(texto) {
  return String(texto || '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[·•]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function escaparRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Nombre seguro para Windows/Linux. */
function sanitizarNombre(nombre, max = 120) {
  const limpio = String(nombre || 'sin_nombre')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[._]+|[._]+$/g, '');
  return (limpio || 'sin_nombre').slice(0, max);
}

function hashCorto(texto, len = 8) {
  return crypto.createHash('sha1').update(String(texto)).digest('hex').slice(0, len);
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function asegurarDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function leerJson(ruta, porDefecto = null) {
  try {
    return JSON.parse(fs.readFileSync(ruta, 'utf8'));
  } catch {
    return porDefecto;
  }
}

function escribirJson(ruta, datos) {
  asegurarDir(path.dirname(ruta));
  const tmp = `${ruta}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(datos, null, 2), 'utf8');
  fs.renameSync(tmp, ruta);
}

/** "24/11/2026" | "24-11-2026" | "2026-11-24" -> { d, m, y } */
function parsearFecha(texto) {
  const s = String(texto).trim();
  let m = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  if (m) return { d: m[1].padStart(2, '0'), m: m[2].padStart(2, '0'), y: m[3] };
  m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (m) return { d: m[3].padStart(2, '0'), m: m[2].padStart(2, '0'), y: m[1] };
  throw new Error(`Fecha no válida: "${texto}" (usa dd/mm/aaaa)`);
}

/** "1.226.050,00" -> 1226050 */
function parsearImporte(texto) {
  if (texto == null) return null;
  const m = String(texto).match(/-?\d{1,3}(?:\.\d{3})*(?:,\d+)?|-?\d+(?:,\d+)?/);
  if (!m) return null;
  const n = Number(m[0].replace(/\./g, '').replace(',', '.'));
  return Number.isFinite(n) ? n : null;
}

/** "24/11/2026 16:52:41" -> timestamp (para ordenar) */
function fechaATimestamp(texto) {
  const m = String(texto || '').match(/(\d{2})\/(\d{2})\/(\d{4})(?:\s+(\d{2}):(\d{2})(?::(\d{2}))?)?/);
  if (!m) return 0;
  return new Date(+m[3], +m[2] - 1, +m[1], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0)).getTime();
}

const ENTIDADES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
function decodificarEntidades(s) {
  return String(s || '')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&([a-z]+);/gi, (m, n) => (n.toLowerCase() in ENTIDADES ? ENTIDADES[n.toLowerCase()] : m));
}

/** ¿El CPV principal (primer código de la ficha) está dentro de la temática? */
function cpvPrincipalEnTematica(cpvTexto, { permitidos, excluidos }) {
  const m = String(cpvTexto || '').match(/\d{8}/);
  if (!m) return true; // sin dato: no se descarta
  return permitidos.some((p) => m[0].startsWith(p)) && !excluidos.some((p) => m[0].startsWith(p));
}

/** Argumentos CLI: --clave=valor, --flag, --no-flag */
function parsearArgs(argv) {
  const out = {};
  for (const arg of argv) {
    const m = arg.match(/^--(no-)?([^=]+)(?:=(.*))?$/);
    if (!m) continue;
    out[m[2]] = m[1] ? false : m[3] === undefined ? true : m[3];
  }
  return out;
}

module.exports = {
  sleep,
  normalizar,
  escaparRegex,
  sanitizarNombre,
  hashCorto,
  sha256,
  asegurarDir,
  leerJson,
  escribirJson,
  parsearFecha,
  parsearImporte,
  fechaATimestamp,
  decodificarEntidades,
  parsearArgs,
  cpvPrincipalEnTematica,
};
