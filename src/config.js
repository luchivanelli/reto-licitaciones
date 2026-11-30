'use strict';
/**
 * Configuración central del scraper.
 * Todo lo que afecta a los resultados está aquí para que cada ejecución sea reproducible.
 * Los valores se pueden sobrescribir desde la línea de comandos (ver src/index.js).
 */
const path = require('path');

module.exports = {
  // Fecha de publicación a buscar (dd/mm/aaaa). Se usa como "desde" y "hasta".
  fechaPublicacion: '24/11/2026',

  // Filtros del reto
  filtros: {
    // Importe: presupuesto base de licitación SIN impuestos (el "Importe" que muestra el portal).
    importeMaximoSinIva: 70000, // estrictamente inferior
    // 'primer-anuncio': el primer "Anuncio de Licitación" del expediente es de la fecha buscada
    //                   (licitaciones publicadas ese día).
    // 'cualquier-publicacion': cualquier publicación ese día (comportamiento nativo del buscador).
    criterioFecha: 'primer-anuncio',
  },

  // URLs verificadas de la Plataforma de Contratación del Sector Público.
  urls: {
    buscadores: 'https://contrataciondelestado.es/wps/portal/plataforma/buscadores',
  },

  // Estrategia de búsqueda.
  // El formulario de licitaciones NO tiene campo de texto libre, por lo que las palabras
  // clave se aplican sobre el "objeto del contrato" de los resultados. Se hacen dos búsquedas:
  //  1) fecha + códigos CPV (rápida y dirigida)
  //  2) solo fecha, recorriendo todas las páginas (cobertura completa para las palabras clave)
  busqueda: {
    cpv: ['72000000', '48000000'], // Servicios TI / Paquetes de software (el filtro es jerárquico)
    barridoCompletoPorFecha: true,
    incluirSoloPorCpv: true, // incluir resultados del filtro CPV aunque no coincida ninguna palabra clave
    // ...siempre que el CPV PRINCIPAL de la ficha sea de software/servicios TI y no de redes,
    // proveedores de Internet o megafonía (evita p. ej. "equipos informáticos + 1 licencia").
    cpvPrincipalPermitido: ['48', '72'],
    cpvPrincipalExcluido: ['4895', '4896', '7241', '727'],
    maxPaginas: 500,
  },

  // Palabras clave por categoría. Cadenas: se comparan sin tildes ni mayúsculas y por palabra completa.
  // RegExp: se aplican sobre el texto original (útil para siglas sensibles a mayúsculas como "IA").
  palabrasClave: {
    'Desarrollo web': [
      'desarrollo web', 'web', 'pagina web', 'paginas web', 'sitio web', 'portal web', 'portales web',
      'aplicacion web', 'aplicaciones web', 'frontend', 'front-end', 'backend', 'back-end',
      'wordpress', 'drupal', 'liferay', 'sede electronica', 'lloc web', 'intranet',
      'comercio electronico', 'e-commerce', 'tienda online', 'accesibilidad web',
    ],
    Software: [
      'software', 'programari', 'desarrollo de software', 'desarrollo de aplicaciones',
      'aplicacion informatica', 'aplicaciones informaticas', 'aplicacio informatica',
      'aplicacion movil', 'aplicaciones moviles', 'app', 'apps', 'sistema de informacion',
      'sistemas de informacion', 'plataforma digital', 'plataforma tecnologica',
      'mantenimiento evolutivo', 'desarrollo informatico', 'programacion informatica',
      'erp', 'crm', 'gestor documental', 'transformacion digital', 'administracion electronica',
      'saas', 'cloud', 'microservicios', 'base de datos', 'bases de datos', 'licencias de software',
    ],
    'Inteligencia artificial': [
      'inteligencia artificial', 'intelligencia artificial', 'adimen artifiziala', /\bIA\b/, /\bI\.A\./,
      'ia generativa', 'machine learning', 'aprendizaje automatico', 'deep learning', 'aprendizaje profundo',
      'redes neuronales', 'chatbot', 'chatbots', 'asistente virtual', 'asistentes virtuales',
      'agente conversacional', 'procesamiento del lenguaje natural', 'procesamiento de lenguaje natural',
      'nlp', 'vision artificial', 'big data', 'analitica de datos', 'analitica avanzada',
      'ciencia de datos', 'data science', 'modelos de lenguaje', 'llm', 'gpt', 'reconocimiento de voz', 'rpa',
    ],
  },

  // Documentos
  documentos: {
    tipos: ['PCAP', 'PPT'],
    maxPliegosSinClasificar: 6, // plataformas agregadas: ficheros cuyo nombre no indica si es PCAP o PPT
    timeoutDescargaMs: 180000,
  },

  navegador: {
    headless: true,
    // El WAF de la plataforma rechaza el user-agent "HeadlessChrome": se usa uno de Chrome estándar.
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
    viewport: { width: 1366, height: 900 },
    timeoutNavegacionMs: 90000,
    timeoutAccionMs: 60000,
    reintentos: 3,
    esperaEntrePeticionesMs: 700, // cortesía con el servidor
  },

  salida: {
    raiz: path.resolve(__dirname, '..', 'output'),
  },
};
