'use strict';
/** Kennis over het WLED-formaat: toestand opschonen, presets lezen en effectbeschrijvingen ontleden. */

const NUM = (min, max) => (v) => (Number.isInteger(v) && v >= min && v <= max ? v : undefined);
const BOOL = (v) => (typeof v === 'boolean' ? v : undefined);
const TEXT = (max) => (v) => (typeof v === 'string' ? v.slice(0, max) : undefined);
const COLORS = (v) => {
  const ok = Array.isArray(v) && v.length <= 3
    && v.every((c) => Array.isArray(c) && (c.length === 3 || c.length === 4) && c.every((x) => Number.isInteger(x) && x >= 0 && x <= 255));
  return ok ? v : undefined;
};
const byte = NUM(0, 255);
const pixel = NUM(0, 65535);

const SEGMENT = {
  id: NUM(0, 63), start: pixel, stop: pixel, startY: pixel, stopY: pixel, grp: byte, spc: byte, of: NUM(-65535, 65535),
  on: BOOL, frz: BOOL, bri: byte, cct: NUM(0, 10091), set: NUM(0, 3), n: TEXT(64), col: COLORS,
  fx: byte, sx: byte, ix: byte, pal: byte, c1: byte, c2: byte, c3: NUM(0, 31), o1: BOOL, o2: BOOL, o3: BOOL,
  sel: BOOL, rev: BOOL, mi: BOOL, rY: BOOL, mY: BOOL, tp: BOOL, si: NUM(0, 3), m12: NUM(0, 7), bm: NUM(0, 31),
};
const STATE = { on: BOOL, bri: byte, transition: pixel, tt: pixel, bs: NUM(0, 31), mainseg: NUM(0, 63), ledmap: NUM(0, 255) };

const pick = (spec, input) => {
  const out = {};
  for (const [key, check] of Object.entries(spec)) {
    const value = check(input?.[key]);
    if (value !== undefined) out[key] = value;
  }
  return out;
};

/** Laat enkel gekende, geldige velden door, zodat een verzoek nooit bv. een herstart of wissen kan bevatten. */
function cleanState(input) {
  const out = pick(STATE, input);
  if (Array.isArray(input?.seg)) out.seg = input.seg.slice(0, 64).map((s) => pick(SEGMENT, s)).filter((s) => s.id !== undefined);
  return out;
}

/** Leest presets.json. Lege plaatsen en het tijdelijke item 0 vallen weg. */
function parsePresets(raw) {
  return Object.entries(raw ?? {})
    .filter(([id, p]) => Number(id) >= 1 && Number(id) <= 250 && p && Object.keys(p).length)
    .map(([id, p]) => {
      const base = { id: Number(id), name: p.n || `Preset ${id}`, ql: p.ql || '' };
      if (Array.isArray(p.playlist?.ps)) return { ...base, type: 'playlist', playlist: normalizePlaylist(p.playlist) };
      const segs = Array.isArray(p.seg) ? p.seg.filter((s) => s && s.stop !== 0) : [];
      if (p.win || !segs.length || segs.some((s) => s.i)) return { ...base, type: 'api', on: p.on };
      const seg = segs.map((s, i) => ({ id: i, ...s }));
      return {
        ...base, type: 'preset', state: cleanState({ ...p, seg }), on: p.on,
        ib: p.bri !== undefined, sb: seg[0].stop !== undefined,
      };
    });
}

function normalizePlaylist(p) {
  const spread = (value, fallback) => p.ps.map((_, i) => (Array.isArray(value) ? value[i] ?? value.at(-1) : value) ?? fallback);
  return {
    ps: p.ps, dur: spread(p.dur, 100), transition: spread(p.transition, 7),
    repeat: Math.max(0, p.repeat ?? 0), end: p.end ?? 0, r: !!p.r || p.repeat < 0,
  };
}

const SLIDERS = [['sx', 'Snelheid'], ['ix', 'Intensiteit'], ['c1', 'Extra 1'], ['c2', 'Extra 2'], ['c3', 'Extra 3']];
const CHECKS = [['o1', 'Optie 1'], ['o2', 'Optie 2'], ['o3', 'Optie 3']];
const COLOR_LABELS = ['Hoofdkleur', 'Achtergrond', 'Derde kleur'];
const DEFAULTS = { sx: 128, ix: 128, c1: 128, c2: 128, c3: 16, o1: false, o2: false, o3: false, m12: 0 };
const BOOLEANS = ['o1', 'o2', 'o3', 'rev', 'mi', 'rY', 'mY'];

/**
 * Ontleedt één regel van /json/fxdata: "sliders en opties;kleuren;palet;vlaggen;standaardwaarden".
 * Een "!" staat voor het standaardlabel, een leeg veld betekent dat het effect de instelling niet gebruikt.
 */
function parseEffect(id, name, data = '') {
  const [params = '', colors = '', palette = '', flags = '', defaults = ''] = data.split(';');
  const label = (text, fallback) => (text === '!' ? fallback : text);
  const effect = { id, name, defaults: { ...DEFAULTS } };
  if (id === 0) Object.assign(effect, { sliders: [], checks: [], colors: [COLOR_LABELS[0], null, null], palette: false });
  else if (!data) {
    Object.assign(effect, {
      sliders: SLIDERS.slice(0, id < 128 ? 2 : 5).map(([key, text]) => ({ key, label: text })), checks: [], colors: COLOR_LABELS, palette: true,
    });
  } else {
    const p = params.split(',');
    const c = colors.split(',');
    const used = (list, offset) => list.map(([key, text], i) => p[offset + i] && { key, label: label(p[offset + i], text) }).filter(Boolean);
    effect.sliders = used(SLIDERS, 0);
    effect.checks = used(CHECKS, 5);
    effect.colors = COLOR_LABELS.map((text, i) => (c[i] ? label(c[i], text) : null));
    effect.palette = palette !== '' && Number.isNaN(Number(palette.split(',')[0]));
  }
  const dims = flags || '1';
  effect.matrixOnly = dims.includes('2') && !/[01]/.test(dims);
  effect.audio = /[vf]/.test(flags);
  for (const part of defaults.split(',')) {
    const [key, value] = part.split('=').map((s) => s.trim());
    if (!key || !(key in SEGMENT) || !/^\d+$/.test(value ?? '')) continue;
    effect.defaults[key] = BOOLEANS.includes(key) ? value !== '0' : Number(value);
  }
  return effect;
}

function parseEffects(names, fxdata) {
  return names.map((name, id) => ({ name, id })).filter(({ name }) => name !== 'RSVD' && name !== '-')
    .map(({ name, id }) => parseEffect(id, name.split('@')[0], fxdata?.[id]));
}

/** Combineert paletnamen met hun kleuren uit /json/palx. Eigen paletten staan alleen in palx. */
function parsePalettes(names, colors) {
  const list = names.map((name, id) => ({ id, name, colors: colors[id] ?? [] }));
  Object.keys(colors).map(Number).filter((id) => id >= names.length).sort((a, b) => b - a)
    .forEach((id, i) => list.push({ id, name: `Eigen palet ${i + 1}`, colors: colors[id] }));
  return list;
}

module.exports = { cleanState, parsePresets, parseEffect, parseEffects, parsePalettes };
