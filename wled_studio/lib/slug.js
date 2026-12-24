'use strict';

/** Naam zoals in een entiteit-ID van Home Assistant. */
const slug = (s) =>
  s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'naamloos';

module.exports = { slug };
