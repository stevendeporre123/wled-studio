'use strict';
const $ = (sel, root = document) => root.querySelector(sel);

/** Bouwt een element; tekst gaat altijd via textContent, dus namen kunnen geen HTML injecteren. */
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'style' || k.startsWith('aria-') || k === 'list') el.setAttribute(k, v);
    else if (v !== undefined) el[k] = v;
  }
  el.append(...children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}

let data; // toestellen, presets en toestand
let ws;
const libraries = new Map(); // effecten en paletten per toestel

async function api(method, url, body) {
  const res = await fetch(`api/${url}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(out.message || `Fout ${res.status}`);
  return out;
}

let toastTimer;
function toast(message, bad = false) {
  const el = $('#toast');
  el.textContent = message;
  el.className = bad ? 'bad' : '';
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), bad ? 6000 : 2500);
}
const run = (fn) => async (...args) => {
  try {
    await fn(...args);
  } catch (err) {
    toast(err.message, true);
  }
};

// ---- modals ----
/** Opent een formulier in een modal. onSave mag een fout gooien: die verschijnt in de modal. */
function openForm(id, title, body, { save = 'Opslaan', onSave, onCancel, onClose, danger, extra }) {
  const dialog = $(id);
  const form = $('form', dialog);
  const error = h('span', { className: 'error', role: 'alert' });
  const submit = h('button', { className: danger ? 'danger' : 'primary', value: 'save' }, save);
  let saved = false;
  form.replaceChildren(
    h('h2', {}, title),
    h('div', { className: 'body' }, body),
    h('div', { className: 'foot' }, extra, error, h('span', { className: 'gap' }),
      h('button', { type: 'button', onclick: () => dialog.close() }, 'Annuleren'), submit),
  );
  form.onsubmit = async (e) => {
    e.preventDefault();
    submit.disabled = true;
    error.textContent = '';
    try {
      await onSave();
      saved = true;
      dialog.close();
    } catch (err) {
      error.textContent = err.message;
    } finally {
      submit.disabled = false;
    }
  };
  dialog.onclose = () => {
    onClose?.();
    if (!saved) onCancel?.();
  };
  dialog.showModal();
}


const confirmDelete = (what, url) =>
  openForm('#d-small', 'Verwijderen', h('p', {}, `${what} verwijderen? Dit kan niet ongedaan gemaakt worden.`), {
    save: 'Verwijderen', danger: true, onSave: () => api('DELETE', url),
  });

const deviceById = (id) => data.devices.find((d) => d.id === id);
const stateOf = (id) => data.state[id] ?? { online: false };
const online = () => data.devices.filter((d) => stateOf(d.id).online && d.info);

function library(id) {
  if (!libraries.has(id)) {
    const promise = api('GET', `devices/${id}/library`).then((lib) => {
      libraries.set(id, lib);
      renderPresets();
      return lib;
    });
    promise.catch(() => libraries.delete(id));
    libraries.set(id, promise);
  }
  return libraries.get(id);
}
const loadedLibrary = (id) => (libraries.get(id)?.effects ? libraries.get(id) : null);

// ---- kleuren ----
const hex = (c) => '#' + [0, 1, 2].map((i) => (c?.[i] ?? 0).toString(16).padStart(2, '0')).join('');
const rgbOf = (color) => [1, 3, 5].map((n) => parseInt(color.slice(n, n + 2), 16));
/** Kleur zoals je ze op de strip ziet, inclusief het witkanaal. */
const shown = (c) => hex([0, 1, 2].map((i) => Math.min(255, (c?.[i] ?? 0) + (c?.[3] ?? 0))));

/** Kleurverloop van een palet als CSS. Sommige paletten gebruiken de kleuren van het segment zelf. */
function paletteCss(palette, col) {
  const stops = (palette?.colors ?? []).map((c, i, all) => {
    if (Array.isArray(c)) return `rgb(${c[1]} ${c[2]} ${c[3]}) ${(c[0] / 255) * 100}%`;
    const at = all.length > 1 ? (i / (all.length - 1)) * 100 : 0;
    if (c === 'r') return `hsl(${i * 90} 85% 55%) ${at}%`;
    return `${shown(col[Number(c[1]) - 1])} ${at}%`;
  });
  if (!stops.length) return 'var(--line)';
  return stops.length === 1 ? stops[0].replace(/ 0%$/, '') : `linear-gradient(90deg, ${stops.join(', ')})`;
}
const ramp = (css, title) => h('span', { className: 'ramp', style: `background:${css}`, title });

function segmentRamp(lib, seg, title) {
  const effect = lib?.effects.find((e) => e.id === seg.fx);
  const palette = lib?.palettes.find((p) => p.id === seg.pal);
  const col = seg.col ?? [];
  if (seg.fx && effect?.palette && palette) return ramp(paletteCss(palette, col), title);
  const used = effect ? effect.colors.map((label, i) => label && shown(col[i])).filter(Boolean) : [shown(col[0])];
  const colors = used.length ? used : [shown(col[0])];
  return ramp(colors.length === 1 ? colors[0] : `linear-gradient(90deg, ${colors.map((c, i) => `${c} ${(i / colors.length) * 100}% ${((i + 1) / colors.length) * 100}%`).join(', ')})`, title);
}

// ---- schuifregelaar ----
function slider(label, value, max, onChange, min = 0) {
  const range = h('input', { type: 'range', min, max, value, 'aria-label': label });
  const num = h('input', { type: 'number', min, max, value, 'aria-label': `${label}, waarde` });
  const apply = (v) => {
    v = Math.max(min, Math.min(max, Math.round(Number(v) || 0)));
    range.value = v;
    if (document.activeElement !== num) num.value = v;
    onChange(v);
  };
  range.addEventListener('input', () => apply(range.value));
  num.addEventListener('input', () => apply(num.value));
  num.addEventListener('blur', () => (num.value = range.value));
  return h('div', { className: 'field' }, h('span', { title: label }, label), range, num);
}
const check = (label, checked, onChange) =>
  h('label', { className: 'switch' }, h('input', { type: 'checkbox', checked, onchange: (e) => onChange(e.target.checked) }), label);

/** Doorzoekbare lijst met één gekozen item. */
function picker(label, items, value, onPick) {
  const list = h('div', { className: 'options' });
  const search = h('input', { type: 'search', placeholder: 'Zoeken…', 'aria-label': `${label} zoeken` });
  const empty = h('p', { hidden: true }, 'Niets gevonden');
  const buttons = items.map((item) => {
    const button = h('button', {
      type: 'button', 'aria-pressed': item.id === value,
      onclick: () => {
        buttons.forEach((b) => b.setAttribute('aria-pressed', b === button));
        onPick(item.id);
      },
    }, h('span', {}, item.name), item.extra);
    button.name_ = item.name.toLowerCase();
    return button;
  });
  search.addEventListener('input', () => {
    const q = search.value.trim().toLowerCase();
    buttons.forEach((b) => (b.hidden = !b.name_.includes(q)));
    empty.hidden = buttons.some((b) => !b.hidden);
  });
  search.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault(); // niet het hele formulier opslaan
    buttons.find((b) => !b.hidden)?.click();
  });
  list.append(...buttons, empty);
  const el = h('div', { className: 'picker' }, h('label', {}, label), search, list);
  el.reveal = () => {
    const current = buttons.find((b) => b.getAttribute('aria-pressed') === 'true');
    if (current) list.scrollTop = current.offsetTop - list.offsetTop - 80;
  };
  return el;
}

// ---- live beeld ----
function livePreview(device) {
  const { matrix, count } = device.info;
  const canvas = h('canvas', { className: `preview${matrix ? ' matrix' : ''}`, width: matrix?.w ?? count, height: matrix?.h ?? 1 });
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', 'Live beeld van de leds');
  const url = new URL(`view/${device.id}`, location.href);
  url.protocol = url.protocol.replace('http', 'ws');
  let socket;
  let stopped = false;
  const open = () => {
    socket = new WebSocket(url);
    socket.binaryType = 'arraybuffer';
    socket.onmessage = (e) => {
      const bytes = new Uint8Array(e.data);
      const grid = bytes[1] === 2;
      const offset = grid ? 4 : 2;
      const w = grid ? bytes[2] : Math.floor((bytes.length - 2) / 3);
      const rows = grid ? bytes[3] : 1;
      if (!w || !rows) return;
      if (canvas.width !== w || canvas.height !== rows) Object.assign(canvas, { width: w, height: rows });
      if (grid) canvas.style.width = `min(100%, ${Math.round((180 * w) / rows)}px)`;
      const image = new ImageData(w, rows);
      for (let i = 0; i < w * rows; i++) {
        image.data.set([bytes[offset + i * 3], bytes[offset + i * 3 + 1], bytes[offset + i * 3 + 2], 255], i * 4);
      }
      canvas.getContext('2d').putImageData(image, 0, 0);
    };
    socket.onclose = () => stopped || setTimeout(() => stopped || open(), 2000);
  };
  open();
  return { canvas, stop: () => { stopped = true; socket.close(); } };
}

// ---- preseteditor ----
const TRANSITIONS = [[0, 'Vervagen'], [1, 'Sprankelen'], [2, 'Vegen naar rechts'], [3, 'Vegen naar links'], [16, 'Duwen naar rechts'], [17, 'Duwen naar links'],
  [4, 'Van buiten naar binnen'], [5, 'Van binnen naar buiten']];
const TRANSITIONS_2D = [[6, 'Vegen omhoog'], [7, 'Vegen omlaag'], [8, 'Openen horizontaal'], [9, 'Openen verticaal'], [18, 'Duwen omhoog'], [19, 'Duwen omlaag'],
  [10, 'Vegen vanuit linksboven'], [11, 'Vegen vanuit rechtsboven'], [12, 'Vegen vanuit rechtsonder'], [13, 'Vegen vanuit linksonder'], [14, 'Cirkel naar buiten'], [15, 'Cirkel naar binnen']];
const BLENDS = ['Bovenste (standaard)', 'Onderste', 'Optellen', 'Aftrekken', 'Verschil', 'Gemiddelde', 'Vermenigvuldigen', 'Delen', 'Lichter', 'Donkerder',
  'Screen', 'Overlay', 'Hard licht', 'Zacht licht', 'Dodge', 'Burn', 'Stencil'];

const select = (options, value, onChange) => {
  const el = h('select', { onchange: () => onChange?.(Number(el.value)) }, options.map(([v, label]) => h('option', { value: v }, label)));
  if (!options.some(([v]) => v === value)) el.append(h('option', { value }, `Nummer ${value}`));
  el.value = value;
  return el;
};

/** Zet een preset om naar een ander toestel: segmenten schalen, effecten en paletten op naam zoeken. */
function translate(state, from, fromLib, to, toLib) {
  const sameName = (kind, id) => {
    const name = fromLib?.[kind].find((x) => x.id === id)?.name;
    return toLib[kind].find((x) => x.name === name)?.id ?? 0;
  };
  const a = from.info.matrix ?? { w: from.info.count, h: 1 };
  const b = to.info.matrix ?? { w: to.info.count, h: 1 };
  const scale = (v, x, y) => Math.max(0, Math.min(y, Math.round((v * y) / x)));
  const seg = state.seg.slice(0, to.info.maxseg).map((s) => ({
    ...s,
    start: scale(s.start, a.w, b.w), stop: scale(s.stop, a.w, b.w),
    ...(to.info.matrix ? { startY: scale(s.startY ?? 0, a.h, b.h), stopY: scale(s.stopY ?? a.h, a.h, b.h) } : { startY: undefined, stopY: undefined }),
    fx: sameName('effects', s.fx), pal: sameName('palettes', s.pal),
    col: s.col?.map((c) => (to.info.rgbw ? [...c, 0].slice(0, 4) : c.slice(0, 3))),
  })).filter((s) => s.stop > s.start);
  return { ...state, seg };
}

async function editPreset(device, preset, { copy = false, from = device } = {}) {
  if (!stateOf(device.id).online) throw new Error(`"${device.name}" is niet bereikbaar`);
  toast(`"${device.name}" laden…`);
  const lib = await library(device.id);
  const before = await api('GET', `devices/${device.id}/snapshot`);
  $('#toast').hidden = true;
  const { matrix, count, maxseg, rgbw } = device.info;
  const isNew = !preset || copy;

  // ---- model ----
  const base = { on: true, bri: before.bri || 128, transition: before.transition ?? 7, bs: before.bs, mainseg: 0 };
  const model = { ...base, ...structuredClone(preset?.state ?? { mainseg: before.mainseg, seg: before.seg }), on: true };
  if (preset) {
    // Zonder bewaarde segmentindeling gelden de segmenten die nu op het toestel staan.
    model.seg = model.seg.map((s) => {
      const now = before.seg.find((x) => x.id === s.id) ?? { start: 0, stop: count };
      return { ...(from === device ? { start: now.start, stop: now.stop, startY: now.startY, stopY: now.stopY } : { start: 0, stop: from.info.matrix?.w ?? from.info.count }), ...s };
    });
    if (from !== device) Object.assign(model, translate(model, from, loadedLibrary(from.id) ?? await library(from.id), device, lib));
  }
  for (const s of model.seg) {
    s.col = [0, 1, 2].map((i) => s.col?.[i] ?? [0, 0, 0]);
    for (const [k, v] of Object.entries({ on: true, bri: 255, fx: 0, pal: 0, sx: 128, ix: 128, c1: 128, c2: 128, c3: 16, grp: 1, spc: 0, of: 0 })) s[k] ??= v;
  }
  if (!model.seg.length) model.seg.push(newSegment(0));
  let current = model.seg[0];
  let ib = preset?.ib ?? true;
  let sb = preset?.sb ?? true;

  function newSegment(id) {
    return {
      id, start: 0, stop: matrix?.w ?? count, ...(matrix ? { startY: 0, stopY: matrix.h } : {}), n: '', on: true, bri: 255, grp: 1, spc: 0, of: 0,
      col: [rgbw ? [255, 160, 60, 0] : [255, 160, 60], [0, 0, 0], [0, 0, 0]], fx: 0, sx: 128, ix: 128, pal: 0, c1: 128, c2: 128, c3: 16,
      o1: false, o2: false, o3: false, rev: false, mi: false, sel: true,
    };
  }

  // ---- live op de strip: wijzigingen bundelen, hoogstens 12 berichten per seconde ----
  let isLive = true;
  let patch = {};
  let timer = null;
  const flush = () => {
    timer = null;
    const { seg, ...rest } = patch;
    patch = {};
    if (ws?.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ type: 'live', device: device.id, state: { on: true, ...rest, tt: 2, ...(seg ? { seg: [...seg.values()] } : {}) } }));
  };
  const push = (changes, segment) => {
    if (!isLive) return;
    if (segment) {
      patch.seg ??= new Map();
      patch.seg.set(segment.id, { ...patch.seg.get(segment.id), id: segment.id, ...changes });
    } else Object.assign(patch, changes);
    timer ??= setTimeout(flush, 80);
  };
  const cancelPush = () => {
    clearTimeout(timer);
    timer = null;
    patch = {};
  };
  const pushAll = () => {
    if (!isLive) return;
    const { seg, ...rest } = model;
    push(rest);
    seg.forEach((s) => push(s, s));
    before.seg.filter((s) => !seg.some((x) => x.id === s.id)).forEach((s) => push({ stop: 0 }, s));
  };
  const undo = () => {
    cancelPush();
    return api('POST', `devices/${device.id}/snapshot`, before);
  };

  // ---- segmenten ----
  const tabs = h('div', { className: 'segments' });
  const panel = h('div', { className: 'segment' });
  const nameOf = (s) => s.n || `Segment ${s.id + 1}`;
  const effects = lib.effects.filter((e) => matrix || !e.matrixOnly);

  const drawTabs = () => tabs.replaceChildren(
    ...model.seg.map((s) => h('button', { type: 'button', 'aria-pressed': s === current, onclick: () => { current = s; drawTabs(); drawSegment(); } }, nameOf(s))),
    h('button', {
      type: 'button', disabled: model.seg.length >= maxseg, title: 'Een segment is een deel van de strip met een eigen kleur en effect',
      onclick: () => {
        let id = 0;
        while (model.seg.some((s) => s.id === id)) id++;
        const s = newSegment(id);
        // Begin waar het laatste segment stopt; is de strip al vol, deel dan het huidige segment in twee.
        const end = Math.max(...model.seg.map((x) => x.stop));
        if (!matrix && end < s.stop) s.start = end;
        else if (current.stop - current.start > 1) {
          Object.assign(s, { start: Math.ceil((current.start + current.stop) / 2), stop: current.stop, startY: current.startY, stopY: current.stopY });
          current.stop = s.start;
          push({ start: current.start, stop: current.stop }, current);
        }
        model.seg.push(s);
        current = s;
        push(s, s);
        drawTabs();
        drawSegment();
      },
    }, 'Segment toevoegen'),
  );

  function drawSegment() {
    const s = current;
    const effect = lib.effects.find((e) => e.id === s.fx) ?? { sliders: [], checks: [], colors: ['Hoofdkleur', null, null], palette: false };
    const set = (changes) => {
      Object.assign(s, changes);
      push(changes, s);
    };
    const bound = (label, key, max) => h('label', {}, label, h('input', {
      type: 'number', min: 0, max, required: true, value: s[key],
      onchange: (e) => {
        if (!e.target.checkValidity()) return;
        s[key] = Number(e.target.value);
        // WLED verwijdert een segment met een ongeldig bereik, dus enkel een geldig bereik doorsturen.
        if (s.stop > s.start && (!matrix || s.stopY > s.startY)) set({ start: s.start, stop: s.stop, ...(matrix ? { startY: s.startY, stopY: s.stopY } : {}) });
      },
    }));
    const head = h('div', { className: 'segment-head' },
      h('label', { className: 'grow' }, 'Naam van het segment (optioneel)', h('input', {
        maxLength: 32, value: s.n ?? '', placeholder: `Segment ${s.id + 1}`, oninput: (e) => { set({ n: e.target.value }); drawTabs(); } })),
      bound(matrix ? 'Van kolom' : 'Van led', 'start', matrix?.w ?? count), bound(matrix ? 'Tot kolom' : 'Tot led', 'stop', matrix?.w ?? count),
      matrix ? [bound('Van rij', 'startY', matrix.h), bound('Tot rij', 'stopY', matrix.h)] : null,
      h('button', {
        type: 'button', className: 'danger', disabled: model.seg.length < 2,
        onclick: () => {
          model.seg = model.seg.filter((x) => x !== s);
          current = model.seg[0];
          patch.seg?.delete(s.id);
          push({ stop: 0 }, s);
          drawTabs();
          drawSegment();
        },
      }, 'Verwijder'));

    const paint = (i, color) => {
      s.col[i] = color;
      push({ col: s.col }, s);
      palettes.recolor();
    };
    const colors = h('div', { className: 'colors' }, effect.colors.map((label, i) => label && h('label', {}, h('input', {
      type: 'color', value: hex(s.col[i]), oninput: (e) => paint(i, [...rgbOf(e.target.value), ...s.col[i].slice(3)]),
    }), label)));
    const white = rgbw ? effect.colors.map((label, i) => label
      && slider(`Wit bij ${label.toLowerCase()}`, s.col[i][3] ?? 0, 255, (v) => paint(i, [...s.col[i].slice(0, 3), v]))) : [];
    const cct = (before.seg.find((x) => x.id === s.id)?.lc ?? 0) & 4 ? slider('Kleurtemperatuur', Math.min(255, s.cct ?? 127), 255, (cct) => set({ cct })) : null;

    const effectPicker = picker('Effect', effects.map((e) => ({
      id: e.id, name: e.name, extra: h('small', {}, [e.matrixOnly && '2D', e.audio && 'geluid'].filter(Boolean).join(', ')),
    })), s.fx, (fx) => {
      const { defaults } = lib.effects.find((e) => e.id === fx);
      set({ fx, ...defaults });
      const top = $('.options', effectPicker).scrollTop;
      const query = $('input', effectPicker).value;
      drawSegment();
      const search = $('.picker input', panel);
      search.value = query;
      search.dispatchEvent(new Event('input'));
      $('.options', panel).scrollTop = top;
      $('.options button[aria-pressed=true]', panel)?.focus({ preventScroll: true });
    });
    const palettes = picker('Palet', lib.palettes.map((p) => ({ id: p.id, name: p.name.replace(/^\* /, ''), extra: ramp(paletteCss(p, s.col)) })), s.pal, (pal) => set({ pal }));
    palettes.recolor = () => palettes.querySelectorAll('.ramp').forEach((r, i) => (r.style.background = paletteCss(lib.palettes[i], s.col)));
    if (!effect.palette) palettes.replaceChildren(h('label', {}, 'Palet'), h('p', { className: 'hint' }, 'Dit effect gebruikt geen palet, enkel de kleuren hierboven.'));

    panel.replaceChildren(...[
      head, colors,
      h('div', { className: 'pickers' }, effectPicker, palettes),
      h('div', { className: 'fields' },
        slider('Helderheid', s.bri, 255, (bri) => set({ bri }), 1), white, cct,
        effect.sliders.map(({ key, label }) => slider(label, s[key], key === 'c3' ? 31 : 255, (v) => set({ [key]: v })))),
      effect.checks.length ? h('div', { className: 'checks' }, effect.checks.map(({ key, label }) => check(label, !!s[key], (v) => set({ [key]: v })))) : null,
      h('details', { open: drawSegment.open, ontoggle: (e) => (drawSegment.open = e.target.open) }, h('summary', {}, 'Meer instellingen van dit segment'),
        h('div', { className: 'segment', style: 'border:0;padding:0' },
          h('div', { className: 'checks' },
            check('Segment aan', s.on, (on) => set({ on })), check('Omgekeerd', !!s.rev, (rev) => set({ rev })), check('Gespiegeld', !!s.mi, (mi) => set({ mi })),
            matrix ? [check('Verticaal omgekeerd', !!s.rY, (rY) => set({ rY })), check('Verticaal gespiegeld', !!s.mY, (mY) => set({ mY })), check('Gekanteld', !!s.tp, (tp) => set({ tp }))] : null),
          h('div', { className: 'fields' },
            slider('Leds per groep', s.grp, 255, (grp) => set({ grp }), 1), slider('Leds ertussen uit', s.spc, 255, (spc) => set({ spc })),
            matrix ? null : slider('Verschuiving', s.of, Math.max(0, s.stop - s.start - 1), (of) => set({ of }))),
          s.bm === undefined ? null : h('label', {}, 'Mengen met onderliggend segment', select(BLENDS.map((b, i) => [i, b]), s.bm, (bm) => set({ bm }))))),
    ].filter(Boolean));
    effectPicker.reveal();
    if (effect.palette) palettes.reveal();
  }

  // ---- formulier ----
  const name = h('input', { required: true, maxLength: 32, value: copy && from === device ? `${preset.name} kopie`.slice(0, 32) : preset?.name ?? '' });
  const transition = h('input', {
    type: 'number', min: 0, max: 65, step: 0.1, required: true, value: model.transition / 10,
    oninput: (e) => e.target.checkValidity() && (model.transition = Math.round(Number(e.target.value) * 10)),
  });
  const view = livePreview(device);
  const effectNote = stateOf(device.id).external
    ? h('p', { className: 'error' }, `Dit toestel krijgt nu live-data (${stateOf(device.id).external}). Je ziet je wijzigingen pas als die bron stopt.`) : null;
  drawTabs();
  openForm('#d-preset', `${isNew ? 'Nieuwe preset' : `Preset "${preset.name}"`} op ${device.name}`, [
    h('div', { className: 'preview-box' }, view.canvas),
    effectNote,
    h('div', { className: 'cols' }, h('label', {}, 'Naam', name), h('label', {}, 'Overgang (seconden)', transition),
      model.bs === undefined ? null : h('label', {}, 'Soort overgang', select(matrix ? [...TRANSITIONS, ...TRANSITIONS_2D] : TRANSITIONS, model.bs, (bs) => { model.bs = bs; push({ bs }); }))),
    slider('Helderheid totaal', model.bri, 255, (bri) => { model.bri = bri; push({ bri }); }, 1),
    tabs, panel,
    h('div', { className: 'checks' },
      check('Helderheid en overgang mee bewaren', ib, (v) => (ib = v)), check('Segmentindeling mee bewaren', sb, (v) => (sb = v))),
  ].filter(Boolean), {
    extra: check('Live op de strip', true, run(async (on) => {
      isLive = on;
      if (on) pushAll();
      else await undo();
    })),
    onClose: view.stop,
    onCancel: run(() => (isLive ? undo() : null)),
    onSave: async () => {
      const wrong = model.seg.find((s) => s.stop <= s.start || (matrix && s.stopY <= s.startY));
      if (wrong) throw new Error(`"${nameOf(wrong)}" heeft geen leds: "tot" moet hoger zijn dan "van"`);
      cancelPush();
      const payload = { name: name.value.trim(), state: model, ib, sb, show: isLive };
      await (isNew ? api('POST', `devices/${device.id}/presets`, payload) : api('PUT', `devices/${device.id}/presets/${preset.id}`, payload));
      toast('Preset opgeslagen');
    },
  });
  drawSegment();
  if (preset) pushAll();
  if (isNew) name.select();
}

// ---- afspeellijst ----
function editPlaylist(device, list, copy = false) {
  if (!stateOf(device.id).online) throw new Error(`"${device.name}" is niet bereikbaar`);
  const isNew = !list || copy;
  const choices = device.presets.filter((p) => isNew || p.id !== list.id).map((p) => [p.id, p.name]);
  if (!choices.length) throw new Error('Maak eerst een paar presets voor dit toestel');
  const name = h('input', { required: true, maxLength: 32, value: copy ? `${list.name} kopie`.slice(0, 32) : list?.name ?? '' });
  const rows = h('div', { className: 'rows' });
  const sync = () => [...rows.children].forEach((r, i, all) => {
    $('.nr', r).textContent = i + 1;
    const [up, down, remove] = r.querySelectorAll('button');
    up.disabled = i === 0;
    down.disabled = i === all.length - 1;
    remove.disabled = all.length < 2;
  });
  const addRow = (ps, dur = 100, tr = 7) => {
    const preset = select(choices, ps);
    preset.setAttribute('aria-label', 'Preset');
    const seconds = h('input', { type: 'number', min: 0, max: 6553, step: 0.1, required: true, value: dur / 10, 'aria-label': 'Duur in seconden' });
    const fade = h('input', { type: 'number', min: 0, max: 65, step: 0.1, required: true, value: tr / 10, 'aria-label': 'Overgang in seconden' });
    const move = (step) => {
      if (step < 0) row.previousElementSibling.before(row);
      else row.nextElementSibling.after(row);
      sync();
    };
    const row = h('div', { className: 'prow' }, h('span', { className: 'nr' }), preset, seconds, fade, h('div', { className: 'acts' },
      h('button', { type: 'button', 'aria-label': 'Omhoog', title: 'Omhoog', onclick: () => move(-1) }, '↑'),
      h('button', { type: 'button', 'aria-label': 'Omlaag', title: 'Omlaag', onclick: () => move(1) }, '↓'),
      h('button', { type: 'button', 'aria-label': 'Stap verwijderen', title: 'Stap verwijderen', onclick: () => { row.remove(); sync(); } }, '×')));
    row.read = () => [Number(preset.value), Math.round(Number(seconds.value) * 10), Math.round(Number(fade.value) * 10)];
    rows.append(row);
    sync();
  };
  const old = list?.playlist;
  if (old) old.ps.forEach((ps, i) => addRow(ps, old.dur[i], old.transition[i]));
  else choices.slice(0, 2).forEach(([id]) => addRow(id));
  const repeat = h('input', { type: 'number', min: 0, max: 127, required: true, value: old?.repeat ?? 0 });
  const end = select([[0, 'Laatste stap blijft staan'], [255, 'Terug naar de preset van ervoor'], ...choices], old?.end ?? 0);
  let shuffle = old?.r ?? false;
  let start = true;
  openForm('#d-playlist', `${isNew ? 'Nieuwe afspeellijst' : `Afspeellijst "${list.name}"`} op ${device.name}`, [
    h('label', {}, 'Naam', name),
    h('div', { className: 'prow phead' }, ...['Nr', 'Preset', 'Duur (seconden)', 'Overgang (seconden)', ''].map((t) => h('span', {}, t))),
    rows,
    h('div', {}, h('button', { type: 'button', onclick: () => rows.children.length < 100 && addRow(choices[rows.children.length % choices.length][0]) }, 'Stap toevoegen')),
    h('div', { className: 'cols' }, h('label', {}, 'Aantal keer (0 = blijven herhalen)', repeat), h('label', {}, 'Daarna', end)),
    check('Willekeurige volgorde', shuffle, (v) => (shuffle = v)),
  ], {
    extra: check('Meteen starten', true, (v) => (start = v)),
    onSave: async () => {
      const steps = [...rows.children].map((r) => r.read());
      const payload = {
        name: name.value.trim(), show: start,
        playlist: { ps: steps.map((s) => s[0]), dur: steps.map((s) => s[1]), transition: steps.map((s) => s[2]), repeat: Number(repeat.value), end: Number(end.value), r: shuffle },
      };
      await (isNew ? api('POST', `devices/${device.id}/playlists`, payload) : api('PUT', `devices/${device.id}/playlists/${list.id}`, payload));
      toast('Afspeellijst opgeslagen');
    },
  });
  if (isNew) name.select();
}

// ---- oefeningen ----
const clock = (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
const MODES = [['fill', 'Oplopend: leds komen erbij'], ['drain', 'Aflopend: leds gaan uit']];
const COLORINGS = [['one', 'Eén kleur'], ['time', 'Verandert onderweg'], ['place', 'Verloop over de strip']];
const ENDINGS = [['party', 'Succeslichtjes'], ['blink', 'Hele strip knippert'], ['full', 'Hele strip blijft branden'], ['none', 'Meteen terug naar de vorige stand']];
const EFFECTS = [['flash', 'Oplichten en uitdoven'], ['wave', 'Golf van begin tot einde'], ['burst', 'Vanuit het midden naar buiten']];
const HEARTS = [['bar', 'Balk: hoe hoger de zone, hoe langer'], ['whole', 'Hele strip in de kleur van de zone']];
const EXPLAIN = {
  timer: 'De strip loopt vol of leeg in een vaste tijd.',
  counter: 'Elke tel brengt de strip een stap verder, bijvoorbeeld met een touchschakelaar. De eerste tel start de teller vanzelf.',
  react: 'De strip licht kort op bij een gebeurtenis, bijvoorbeeld van een druksensor. Dat kan ook bovenop een andere oefening.',
  heart: 'De strip toont in welke zone de hartslag zit. De hartslag komt uit een sensor in Home Assistant.',
  pacer: 'Een lichtpunt loopt heen en weer op een vast tempo. De trainee houdt het bij en keert aan elk uiteinde. Het tempo kan per niveau stijgen, zoals bij een beeptest.',
  tap: 'Een willekeurige strip gaat aan. Ze dooft als de bijhorende knop ingedrukt wordt, en dan volgt de volgende. De app meet de reactietijd.',
};
/** Begininstellingen die bij een soort passen. */
const START = {
  timer: {}, counter: { goal: 20, end: 'party', from: '#ff0000', to: '#00ff00' }, react: { seconds: 1, from: '#ffffff' }, heart: { end: 'none' }, tap: { goal: 10, end: 'party', from: '#0050ff' },
  pacer: { end: 'party', from: '#00ff00' },
};
/** Keuzelijst met tekstwaarden. */
const choice = (options, value, onChange, label) => {
  const el = h('select', { onchange: () => onChange(el.value) }, options.map(([v, name]) => h('option', { value: v }, name)));
  if (label) el.setAttribute('aria-label', label);
  el.value = value;
  return el;
};
const lanes = (n) => `${n} ${n === 1 ? 'baan' : 'banen'}`;
const exerciseColors = (ex) => {
  if (ex.kind === 'heart') return ramp(`linear-gradient(90deg, ${ZONES.slice(1).join(', ')})`);
  return ramp(ex.color === 'one' || ['tap', 'react', 'pacer'].includes(ex.kind) ? ex.from : `linear-gradient(90deg, ${ex.from}, ${ex.to})`);
};
const summary = (ex) => ({
  timer: () => `${clock(ex.seconds)}, ${ex.mode === 'fill' ? 'oplopend' : 'aflopend'}`,
  counter: () => `Tot ${ex.goal}, ${ex.mode === 'fill' ? 'oplopend' : 'aflopend'}`,
  react: () => EFFECTS.find(([v]) => v === ex.effect)[1],
  heart: () => `Maximaal ${ex.maxHr} bpm`,
  pacer: () => `${ex.speed} km/u${ex.stepSpeed ? `, +${ex.stepSpeed} per ${ex.stepSeconds} s` : ''}`.replaceAll('.', ','),
  tap: () => `${ex.goal} rondes, ${ex.strips.length} ${ex.strips.length === 1 ? 'strip' : 'strips'}`,
})[ex.kind]();

function newExercise() {
  if (!data.devices.length) throw new Error('Voeg eerst een toestel toe');
  let kind = 'timer';
  const buttons = Object.entries(KINDS).map(([id, { label }]) => h('button', {
    type: 'button', 'aria-pressed': id === kind,
    onclick: (e) => {
      kind = id;
      buttons.forEach((b) => b.setAttribute('aria-pressed', b === e.currentTarget));
    },
  }, h('b', {}, label), h('span', {}, EXPLAIN[id])));
  openForm('#d-small', 'Nieuwe oefening', h('div', { className: 'kinds' }, buttons), { save: 'Verder', onSave: () => editExercise(null, { kind }) });
}

function editExercise(ex, { copy = false, kind = ex?.kind } = {}) {
  const isNew = !ex || copy;
  const whole = (d) => ({ device: d.id, start: 0, stop: null, rev: false });
  const model = structuredClone(ex ?? { ...DEFAULTS, ...START[kind], kind, name: '', strips: data.devices.slice(0, 2).map(whole) });
  delete model.id;
  delete model.slug;
  if (copy) model.name = `${ex.name} kopie`.slice(0, 40);

  // ---- velden; elk veld toont enkel bij de soorten waarvoor het geldt ----
  const only = (kinds, el) => (kinds.split(' ').includes(kind) ? el : null);
  const number = (key, label, min, max, quick = [], step = 1) => {
    const input = h('input', { type: 'number', min, max, step, required: true, value: model[key], oninput: () => { if (input.checkValidity()) model[key] = Number(input.value); } });
    return h('label', {}, label, h('span', { className: 'quick' }, input,
      quick.map(([value, text]) => h('button', { type: 'button', onclick: () => { input.value = model[key] = value; } }, text))));
  };
  const pick = (key, label, options) => h('label', {}, label, choice(options, model[key], (v) => { model[key] = v; sync(); }));
  const colorInput = (key) => h('label', {}, h('input', { type: 'color', value: model[key], oninput: (e) => { model[key] = e.target.value; } }), h('span', {}));
  const name = h('input', { required: true, maxLength: 40, value: model.name, placeholder: { timer: 'Sprint', counter: 'Squats', react: 'Druksensor links', heart: 'Hartslag', tap: 'Reactietest', pacer: 'Shuttle run' }[kind] });
  const from = colorInput('from');
  const to = colorInput('to');
  const endSeconds = number('endSeconds', 'Hoelang (seconden)', 1, 60);
  const bar = kind === 'timer' || kind === 'counter';
  const sync = () => {
    to.hidden = !bar || model.color === 'one';
    $('span', from).textContent = !bar || model.color === 'one' ? 'Kleur' : model.color === 'time' ? 'Kleur bij de start' : 'Kleur aan het begin';
    $('span', to).textContent = model.color === 'time' ? 'Kleur op het einde' : 'Kleur aan het einde';
    endSeconds.hidden = model.end === 'none';
  };

  // ---- strips ----
  const rows = h('div', { className: 'rows' });
  const drawStrips = () => rows.replaceChildren(...model.strips.map((s, i) => {
    const count = deviceById(s.device)?.info?.count;
    const bound = (key, label, placeholder) => h('input', {
      type: 'number', min: key === 'stop' ? 1 : 0, max: 65535, required: key === 'start', value: s[key] ?? '', placeholder, 'aria-label': label,
      oninput: (e) => { s[key] = e.target.value === '' ? (key === 'stop' ? null : 0) : Number(e.target.value); },
    });
    return h('div', { className: 'srow' },
      h('span', { className: 'nr' }, i + 1),
      choice(data.devices.map((d) => [d.id, d.name]), s.device, (v) => { s.device = v; drawStrips(); }, 'Toestel'),
      bound('start', 'Van led'), bound('stop', 'Tot led', count ? `einde (${count})` : 'einde'),
      check('Omgekeerd', s.rev, (v) => (s.rev = v)),
      h('button', { type: 'button', disabled: model.strips.length < 2, 'aria-label': 'Strip verwijderen', title: 'Strip verwijderen', onclick: () => { model.strips.splice(i, 1); drawStrips(); } }, '×'));
  }));
  const lengthOf = (s) => (s.stop ?? deviceById(s.device)?.info?.count ?? 0) - s.start;
  const addStrip = () => {
    if (model.strips.length >= 16) return;
    const free = data.devices.find((d) => !model.strips.some((s) => s.device === d.id));
    const longest = model.strips.reduce((a, b) => (lengthOf(b) > lengthOf(a) ? b : a));
    // Alle toestellen al in gebruik: deel de langste strip in twee, bv. links en rechts op één controller.
    if (!free && lengthOf(longest) > 1) {
      const middle = longest.start + Math.ceil(lengthOf(longest) / 2);
      model.strips.splice(model.strips.indexOf(longest) + 1, 0, { ...longest, start: middle });
      longest.stop = middle;
    } else model.strips.push(whole(free ?? data.devices[0]));
    drawStrips();
  };
  // Een aan/uit-oefening heeft meerdere strips nodig om af te wisselen.
  if (!ex && kind === 'tap') while (model.strips.length < 4) addStrip();

  // ---- voorbeeld in de browser, ook zonder aangesloten strip ----
  const canvas = h('canvas', { className: 'preview', width: 60, height: 1, role: 'img' });
  canvas.setAttribute('aria-label', 'Voorbeeld van de oefening');
  const caption = h('span', { className: 'clock' });
  let began = performance.now();
  let frame;
  let beat = 0;
  let previous = began;
  let pacer = newPacer(model);
  /** Speelt de oefening na en geeft de stand op tijdstip t, of null als ze gedaan is. */
  const simulate = (t, dt) => {
    const ending = (after) => (model.end !== 'none' && after < model.endSeconds ? { phase: 'end', t: after, text: 'Afgelopen' } : null);
    if (kind === 'timer') return t < model.seconds ? { phase: 'run', t, text: clock(Math.ceil(model.seconds - t)) } : ending(t - model.seconds);
    if (kind === 'counter') {
      const count = Math.floor(t * 2);
      return count < model.goal ? { phase: 'run', t, count, text: `${count} van ${model.goal}` } : ending(t - model.goal / 2);
    }
    if (kind === 'react') return t < model.seconds + 1 ? { phase: 'run', t, text: 'Gebeurtenis' } : null;
    if (kind === 'heart') {
      const bpm = Math.round(model.maxHr * (0.45 + t / 40));
      beat += (dt * bpm) / 60;
      return t < 22 ? { phase: 'run', t, bpm, beat, text: `${bpm} bpm, zone ${zoneOf(bpm, model.maxHr)}` } : null;
    }
    if (kind === 'pacer') {
      if (!t) pacer = newPacer(model);
      movePacer(model, pacer, dt);
      if (model.lanes && pacer.lane >= model.lanes) {
        pacer.done ??= t;
        return ending(t - pacer.done);
      }
      return { phase: 'run', t, pacer, text: pacer.wait > 0 ? `Start over ${Math.ceil(pacer.wait)}` : `Baan ${pacer.lane + 1}, ${pacer.speed.toFixed(1).replace('.', ',')} km/u` };
    }
    const round = Math.floor(t);
    if (round >= Math.min(8, model.goal)) return ending(t - Math.min(8, model.goal));
    return { phase: 'run', t, target: t % 1 < 0.7 ? (round * 3 + 1) % model.strips.length : null, text: `Ronde ${round + 1}` };
  };
  const draw = () => {
    const now = performance.now();
    let s = simulate((now - began) / 1000, (now - previous) / 1000);
    previous = now;
    if (!s) {
      began = now;
      beat = 0;
      s = simulate(0, 0);
    }
    // Bij aan/uit staan alle strips naast elkaar, anders volstaat de eerste.
    const parts = (kind === 'tap' ? model.strips : [model.strips[0]]).map((strip, i) => exerciseFrame(model, Math.max(1, Math.min(500, lengthOf(strip) || 60)), s, i));
    const total = parts.reduce((sum, p) => sum + p.length / 3, 0);
    if (canvas.width !== total) canvas.width = total;
    const image = new ImageData(total, 1);
    let at = 0;
    for (const p of parts) for (let i = 0; i < p.length; i += 3) image.data.set([p[i], p[i + 1], p[i + 2], 255], 4 * at++);
    canvas.getContext('2d').putImageData(image, 0, 0);
    caption.textContent = s.text;
    frame = requestAnimationFrame(draw);
  };
  const jump = (label, at) => h('button', { type: 'button', onclick: () => { began = performance.now() - at() * 1000; } }, label);
  const length = kind === 'counter' ? () => model.goal / 2 : () => model.seconds;

  openForm('#d-exercise', isNew ? `Nieuwe oefening: ${KINDS[kind].label.toLowerCase()}` : `${KINDS[kind].label} "${ex.name}"`, [
    h('div', { className: 'preview-box' }, canvas, h('div', { className: 'preview-bar' }, caption,
      bar ? [jump('Begin', () => 0), jump('Halverwege', () => length() / 2), jump('Einde', () => Math.max(0, length() - 3))] : null,
      h('span', { className: 'hint' }, kind === 'tap' ? 'Voorbeeld van alle strips naast elkaar' : 'Voorbeeld van de eerste strip'))),
    h('p', { className: 'hint' }, EXPLAIN[kind]),
    h('div', { className: 'cols' }, h('label', {}, 'Naam', name),
      only('timer', number('seconds', 'Duur (seconden)', 1, 3600, [[30, '30 s'], [60, '1 min']])),
      only('counter', number('goal', 'Aantal tellen tot het doel', 1, 1000)),
      only('pacer', number('meters', 'Lengte van de baan (meter)', 1, 200, [], 0.1)),
      only('tap', number('goal', 'Aantal rondes', 1, 1000)),
      only('react', number('seconds', 'Duur van het effect (seconden)', 1, 60)),
      only('heart', number('maxHr', 'Maximale hartslag', 100, 230))),
    h('div', { className: 'cols' },
      only('timer counter', pick('mode', 'Richting', MODES)), only('timer counter', pick('color', 'Kleur', COLORINGS)),
      only('react', pick('effect', 'Effect', EFFECTS)), only('heart', pick('heart', 'Weergave', HEARTS)),
      only('tap', number('pause', 'Pauze tussen twee strips (seconden)', 0, 30))),
    only('pacer', h('div', { className: 'cols' },
      number('speed', 'Starttempo (km/u)', 1, 25, [], 0.1), number('stepSpeed', 'Sneller per niveau (km/u, 0 = vast tempo)', 0, 5, [], 0.1),
      number('stepSeconds', 'Duur van een niveau (seconden)', 5, 600), number('lanes', 'Aantal banen (0 = tot je stopt)', 0, 1000))),
    kind === 'heart'
      ? h('div', { className: 'zones' }, ZONES.slice(1).map((c, i) => h('span', {}, h('i', { style: `background:${c}` }), `Zone ${i + 1}: vanaf ${50 + i * 10} %`)))
      : h('div', { className: 'colors' }, from, to),
    only('timer', check('Vloeiend bewegen in plaats van één stap per seconde', model.smooth, (v) => (model.smooth = v))),
    only('heart', check('Mee kloppen met de hartslag', model.pulse, (v) => (model.pulse = v))),
    only('timer counter tap pacer', h('div', { className: 'cols' }, pick('end', kind === 'timer' ? 'Als de tijd om is' : kind === 'pacer' ? 'Als alle banen gelopen zijn' : 'Als het doel gehaald is', ENDINGS), endSeconds)),
    h('div', { className: 'srow phead' }, ['Nr', 'Strip', 'Van led', 'Tot led (leeg = einde)', ''].map((t) => h('span', {}, t))),
    rows,
    h('div', {}, h('button', { type: 'button', onclick: addStrip }, 'Strip toevoegen')),
  ].filter(Boolean), {
    onClose: () => cancelAnimationFrame(frame),
    onSave: async () => {
      model.name = name.value.trim();
      await (isNew ? api('POST', 'exercises', model) : api('PUT', `exercises/${ex.id}`, model));
      toast('Oefening opgeslagen');
    },
  });
  drawStrips();
  sync();
  draw();
  if (isNew) name.select();
}

/** Kant-en-klare dashboardkaart met de knoppen en standen van een oefening. */
function exerciseCard(ex) {
  const id = (domain, key) => `${domain}.wled_${KINDS[ex.kind].word}_${ex.slug}_${key}`;
  const act = (action, entity, data) => ({ action: 'perform-action', perform_action: action, target: { entity_id: entity }, ...(data && { data }) });
  const tile = (domain, key, name) => ({ type: 'tile', entity: id(domain, key), name });
  const press = (key, name, icon, color) => {
    const action = act('button.press', id('button', key));
    return { ...tile('button', key, name), icon, color, hide_state: true, vertical: true, tap_action: action, icon_tap_action: action };
  };
  const setter = (key, name, value) => ({ type: 'button', name, tap_action: act('number.set_value', id('number', key), { value }) });
  const control = [press('start', 'Start', 'mdi:play', 'green'), press('stop', 'Reset', 'mdi:restart', 'red')];
  const status = tile('sensor', 'toestand', 'Toestand');
  const cards = {
    timer: () => [status, tile('sensor', 'resterend', 'Resterend'), ...control, tile('number', 'duur', 'Duur'),
      { type: 'horizontal-stack', cards: [setter('duur', '30 s', 30), setter('duur', '1 min', 60)] }],
    counter: () => [status, tile('sensor', 'stand', 'Stand'), ...control, press('tel', 'Tel', 'mdi:plus-one', 'blue'), tile('number', 'doel', 'Doel')],
    react: () => [press('reageer', 'Reageer', 'mdi:flash', 'amber')],
    heart: () => [status, tile('sensor', 'zone', 'Zone'), ...control, tile('number', 'hartslag', 'Hartslag')],
    pacer: () => [status, tile('sensor', 'niveau', 'Niveau'), ...control, tile('sensor', 'banen', 'Banen'), tile('sensor', 'afstand', 'Afstand'),
      tile('sensor', 'snelheid', 'Snelheid nu'), tile('number', 'tempo', 'Starttempo')],
    tap: () => [status, tile('sensor', 'stand', 'Stand'), ...control, tile('sensor', 'reactietijd', 'Reactietijd'), tile('sensor', 'gemiddelde', 'Gemiddeld'),
      ...ex.strips.map((_, i) => press(`knop_${i + 1}`, `Knop ${i + 1}`, 'mdi:gesture-tap-button', 'blue')), tile('number', 'rondes', 'Rondes')],
  }[ex.kind]();
  return { type: 'grid', title: ex.name, columns: ex.kind === 'react' ? 1 : 2, square: false, cards };
}

/** Zet een eenvoudig object om naar YAML; tekst gaat tussen aanhalingstekens als ze anders verkeerd gelezen kan worden. */
function yaml(value, indent = '') {
  if (Array.isArray(value)) return value.map((v) => `${indent}- ${yaml(v, `${indent}  `).trimStart()}`).join('');
  if (typeof value !== 'object') return `${indent}${/^[a-z][\w.:-]*$/i.test(value) && !/^(on|off|yes|no|true|false|null|y|n)$/i.test(value) ? value : JSON.stringify(value)}\n`;
  return Object.entries(value).map(([k, v]) => `${indent}${k}:${typeof v === 'object' ? `\n${yaml(v, `${indent}  `)}` : ` ${yaml(v)}`}`).join('');
}

function showCard(ex) {
  const code = h('textarea', { readOnly: true, rows: 14, value: yaml(exerciseCard(ex)), spellcheck: false, 'aria-label': 'Code van de kaart' });
  openForm('#d-exercise', `Dashboardkaart voor "${ex.name}"`, [
    h('p', {}, 'Een kaart met de knoppen en standen van deze oefening. Kopieer de code, bewerk je dashboard in Home Assistant, kies "Kaart toevoegen", dan "Handmatig", en plak ze daar.'),
    code,
  ], {
    save: 'Kopieer code',
    onSave: async () => {
      code.select();
      // Het klembord is enkel beschikbaar via https; anders werkt de oudere methode nog.
      const ok = await navigator.clipboard?.writeText(code.value).then(() => true, () => false);
      if (!ok && !document.execCommand('copy')) throw new Error('Kopiëren lukt niet. De code is geselecteerd: druk op Ctrl+C.');
      toast('Code gekopieerd');
    },
  });
}

// ---- toestel kiezen, kopiëren en toevoegen ----
/** Vraagt op welk toestel, tenzij er maar één keuze is. */
function chooseDevice(title, then) {
  const list = online();
  if (!list.length) throw new Error('Geen enkel toestel is bereikbaar');
  const preferred = list.find((d) => d.id === $('#filter').value);
  if (preferred || list.length === 1) return then(preferred ?? list[0]);
  const pick = h('select', {}, list.map((d) => h('option', { value: d.id }, d.name)));
  openForm('#d-small', title, h('label', {}, 'Toestel', pick), { save: 'Verder', onSave: () => then(deviceById(pick.value)) });
}

function copyPreset(device, preset) {
  const list = online();
  if (preset.type === 'playlist' || list.length < 2) return preset.type === 'playlist' ? editPlaylist(device, preset, true) : editPreset(device, preset, { copy: true });
  const pick = h('select', {}, list.map((d) => h('option', { value: d.id }, d.id === device.id ? `${d.name} (zelfde toestel)` : d.name)));
  pick.value = (list.find((d) => d.id !== device.id) ?? device).id;
  openForm('#d-small', `"${preset.name}" kopiëren`, [
    h('label', {}, 'Naar', pick),
    h('p', { className: 'hint' }, 'De segmenten worden aangepast aan het aantal leds. Je kunt alles nog bijregelen voor je opslaat.'),
  ], { save: 'Verder', onSave: () => editPreset(deviceById(pick.value), preset, { copy: true, from: device }) });
}

function addDevice() {
  const host = h('input', { required: true, placeholder: '192.168.1.60', autocomplete: 'off', pattern: '[A-Za-z0-9.\\-]+(:[0-9]{1,5})?', title: 'Een IP-adres of hostnaam' });
  const found = h('div', { className: 'found' });
  const search = h('button', { type: 'button' }, 'Zoek op het netwerk');
  search.onclick = run(async () => {
    search.disabled = true;
    search.textContent = 'Zoeken…';
    try {
      const list = (await api('POST', 'discover', {})).filter((d) => !d.known);
      found.replaceChildren(...(list.length
        ? list.map((d) => h('button', { type: 'button', onclick: () => (host.value = d.ip) }, `${d.ip} – ${d.name}`))
        : [h('p', { className: 'hint' }, 'Geen nieuwe toestellen gevonden. Vul het IP-adres zelf in; je vindt het in de WLED-app of in je router.')]));
      if (list.length === 1) host.value = list[0].ip;
    } finally {
      search.disabled = false;
      search.textContent = 'Zoek op het netwerk';
    }
  });
  openForm('#d-small', 'Toestel toevoegen', [h('div', {}, search), found, h('label', {}, 'IP-adres', host)], {
    save: 'Toevoegen',
    onSave: async () => {
      const { name } = await api('POST', 'devices', { host: host.value.trim() });
      toast(`"${name}" toegevoegd`);
    },
  });
  search.click();
}

// ---- tabellen ----
const text = (fn) => (row, type, r) => (type === 'display' ? document.createTextNode(fn(r)) : fn(r));
const node = (fn) => (row, type, r) => (type === 'display' ? fn(r) : '');
const acts = (...buttons) => h('div', { className: 'acts' }, buttons);
const btn = (label, onclick, className = '') => h('button', { type: 'button', className, onclick: run(onclick) }, label);
const PRESET_KINDS = { preset: 'Preset', playlist: 'Afspeellijst', api: 'WLED-commando' };

const tables = {};
function makeTable(id, empty, columns, order) {
  tables[id] = new DataTable(`#t-${id}`, {
    data: [], columns: columns.map((c) => ({ data: null, ...c })), order, rowId: 'key', autoWidth: false, paging: false, info: false,
    layout: { topStart: null, topEnd: 'search', bottomStart: null, bottomEnd: null },
    language: { search: 'Zoeken:', zeroRecords: 'Niets gevonden', emptyTable: empty },
  });
}

function describe({ device, preset }) {
  if (preset.type === 'playlist') return `${preset.playlist.ps.length} stappen`;
  if (preset.type === 'api') return '';
  const lib = loadedLibrary(device.id);
  if (!lib) return '';
  return [...new Set(preset.state.seg.map((s) => lib.effects.find((e) => e.id === s.fx)?.name ?? `Effect ${s.fx}`))].join(', ');
}
function ramps({ device, preset }) {
  const lib = loadedLibrary(device.id);
  let segs = preset.state?.seg ?? [];
  if (preset.type === 'playlist') segs = preset.playlist.ps.map((id) => device.presets.find((p) => p.id === id)?.state?.seg[0]).filter(Boolean);
  return h('div', { className: 'swatches' }, segs.slice(0, 4).map((s) => segmentRamp(lib, s, s.n || '')));
}

function initTables() {
  makeTable('presets', 'Nog geen presets. Maak er een met "Nieuwe preset".', [
    { title: 'Kleuren', orderable: false, render: node(ramps) },
    { title: 'Naam', render: text((r) => r.preset.name) },
    { title: 'Toestel', render: text((r) => r.device.name) },
    { title: 'Soort', render: text((r) => PRESET_KINDS[r.preset.type]) },
    { title: 'Effect', render: text(describe) },
    { title: '', orderable: false, render: node(({ device, preset }) => {
      const url = `devices/${device.id}/presets/${preset.id}`;
      const edit = preset.type === 'playlist' ? () => editPlaylist(device, preset) : () => editPreset(device, preset);
      return acts(
        btn('Activeer', () => api('POST', `${url}/activate`), 'primary'),
        preset.type === 'api' ? null : [btn('Bewerk', edit), btn('Kopieer', () => copyPreset(device, preset))],
        btn('Verwijder', () => confirmDelete(`"${preset.name}" op ${device.name}`, url), 'danger'));
    }) },
  ], [[2, 'asc'], [1, 'asc']]);
  makeTable('exercises', 'Nog geen oefeningen. Maak er een met "Nieuwe oefening".', [
    { title: 'Kleuren', orderable: false, render: node(({ ex }) => exerciseColors(ex)) },
    { title: 'Naam', render: text((r) => r.ex.name) },
    { title: 'Soort', render: text((r) => KINDS[r.ex.kind].label) },
    { title: 'Instelling', render: text((r) => summary(r.ex)) },
    { title: 'Toestand', orderable: false, render: node(() => h('span', { className: 'progress' })) },
    { title: '', orderable: false, render: node(({ ex }) => {
      const send = (label, command, className) => btn(label, () => api('POST', `exercises/${ex.id}/${command}`, {}), className);
      return acts(
        ex.kind === 'react' ? send('Reageer', 'trigger', 'primary') : [send('Start', 'start', 'primary'), send('Reset', 'stop', 'stop')],
        ex.kind === 'counter' ? send('Tel', 'count') : null, ex.kind === 'tap' ? send('Tik', 'hit') : null,
        btn('Kaart', () => showCard(ex)), btn('Bewerk', () => editExercise(ex)), btn('Kopieer', () => editExercise(ex, { copy: true })),
        btn('Verwijder', () => confirmDelete(`Oefening "${ex.name}"`, `exercises/${ex.id}`), 'danger'));
    }) },
  ], [[1, 'asc']]);
  makeTable('devices', 'Nog geen toestellen. Kies "Toestel toevoegen".', [
    { title: 'Naam', render: text((r) => r.device.name) },
    { title: 'Toestand', orderable: false, render: node(() => h('span', { className: 'chip' })) },
    { title: 'Helderheid', orderable: false, render: node(({ device }) => {
      const url = `devices/${device.id}/light`;
      const level = h('input', { type: 'range', min: 1, max: 255, 'aria-label': `Helderheid van ${device.name}` });
      let timer = null;
      level.oninput = () => {
        level.busy = Date.now();
        timer ??= setTimeout(run(() => {
          timer = null;
          return api('POST', url, { on: true, bri: Number(level.value) });
        }), 120);
      };
      return h('div', { className: 'light' },
        h('input', { type: 'checkbox', 'aria-label': `${device.name} aan`, onchange: run((e) => api('POST', url, { on: e.target.checked })) }), level);
    }) },
    { title: 'Leds', render: (d, type, { device: { info } }) => (type === 'display' ? (info?.matrix ? `${info.matrix.w} × ${info.matrix.h}` : info?.count ?? '') : info?.count ?? 0) },
    { title: 'Adres', render: node(({ device }) => h('a', { href: `http://${device.host}/`, target: '_blank', rel: 'noreferrer', title: 'WLED zelf openen' }, device.host)) },
    { title: 'WLED', render: text((r) => r.device.info?.ver ?? '') },
    { title: '', orderable: false, render: node(({ device }) => acts(
      btn('Verwijder', () => openForm('#d-small', 'Toestel verwijderen', h('p', {}, `"${device.name}" uit deze app halen? De presets blijven op het toestel zelf staan.`), {
        save: 'Verwijderen', danger: true, onSave: () => api('DELETE', `devices/${device.id}`),
      }), 'danger'))) },
  ], [[0, 'asc']]);
}

// ---- weergave ----
function renderPresets() {
  if (!data) return;
  const filter = $('#filter').value;
  const rows = data.devices.filter((d) => !filter || d.id === filter)
    .flatMap((device) => device.presets.map((preset) => ({ key: `p-${device.id}-${preset.id}`, device, preset })));
  tables.presets.clear().rows.add(rows).draw(false);
  tables.presets.column(2).visible(data.devices.length > 1 && !filter);
  renderState();
}

function renderState() {
  tables.presets.rows().every(function () {
    const { device, preset } = this.data();
    const s = stateOf(device.id);
    this.node()?.classList.toggle('active', !!s.online && s.on && s.active === preset.id);
  });
  tables.devices.rows().every(function () {
    const row = this.node();
    if (!row) return;
    const s = stateOf(this.data().device.id);
    const chip = $('.chip', row);
    chip.classList.toggle('ok', !!s.online);
    chip.textContent = s.online ? (s.external ? `Live-data (${s.external})` : 'Verbonden') : s.error ? s.error[0].toUpperCase() + s.error.slice(1) : 'Verbinden…';
    const [on, level] = row.querySelectorAll('.light input');
    on.checked = !!s.on;
    on.disabled = level.disabled = !s.online;
    if (Date.now() - (level.busy ?? 0) > 1500) level.value = s.bri || 1;
  });
  renderStatus();
  for (const d of online()) if (!libraries.has(d.id)) library(d.id).catch?.(() => {});
}

function renderExercises() {
  tables.exercises.rows().every(function () {
    const row = this.node();
    if (!row) return;
    const { ex } = this.data();
    const s = data.exerciseState[ex.id];
    if (!s) return;
    const busy = {
      timer: () => `Nog ${clock(s.remaining)}`, counter: () => `${s.count} van ${ex.goal}`, react: () => 'Reageert', heart: () => `${s.bpm} bpm, zone ${s.zone}`,
      pacer: () => `Niveau ${s.level}, ${lanes(s.count)}`,
      tap: () => `${s.count} van ${ex.goal}${s.reaction === null ? '' : `, ${s.reaction.toFixed(2)} s`}`,
    }[ex.kind];
    const rest = ex.kind === 'tap' && s.average !== null ? `Gemiddeld ${s.average.toFixed(2)} s`
      : ex.kind === 'pacer' && s.count ? `Laatst: niveau ${s.level}, ${lanes(s.count)}` : 'Stil';
    const cell = $('.progress', row);
    cell.textContent = s.error ?? { idle: () => rest, run: busy, end: () => 'Afgelopen' }[s.phase]();
    cell.classList.toggle('error', !!s.error);
    row.classList.toggle('active', s.phase !== 'idle');
    const stop = $('.stop', row);
    if (stop) stop.disabled = s.phase === 'idle';
  });
}

function renderStatus() {
  const { mqtt, version } = data.status;
  const chip = (ok, label) => h('span', { className: `chip ${ok ? 'ok' : ''}` }, label);
  const total = data.devices.length;
  const up = data.devices.filter((d) => stateOf(d.id).online).length;
  $('#chips').replaceChildren(
    chip(total && up === total, total ? `${up} van ${total} toestellen verbonden` : 'Geen toestellen'),
    chip(mqtt.connected, mqtt.connected ? 'Home Assistant gekoppeld' : 'Home Assistant niet gekoppeld'),
  );
  const notes = [];
  if (!total) notes.push(h('p', {}, 'Voeg eerst een WLED-toestel toe. ', btn('Toestel toevoegen', addDevice)));
  if (!mqtt.connected) notes.push(h('p', {}, `Presets zijn nog niet beschikbaar in Home Assistant. ${mqtt.error ?? 'Verbinden met MQTT…'}`));
  const signature = notes.map((n) => n.textContent).join();
  const notice = $('#notice');
  if (notice.dataset.shown !== signature) {
    notice.dataset.shown = signature;
    notice.replaceChildren(...notes);
    notice.hidden = !notes.length;
  }
  $('#version').textContent = `Versie ${version}`;
  $('#new-preset').disabled = $('#new-playlist').disabled = $('#all-off').disabled = !up;
}

function renderData() {
  const filter = $('#filter');
  const chosen = filter.value;
  filter.replaceChildren(h('option', { value: '' }, 'Alle toestellen'), ...data.devices.map((d) => h('option', { value: d.id }, d.name)));
  filter.value = data.devices.some((d) => d.id === chosen) ? chosen : '';
  filter.hidden = data.devices.length < 2;
  tables.devices.clear().rows.add(data.devices.map((device) => ({ key: `d-${device.id}`, device }))).draw(false);
  tables.exercises.clear().rows.add(data.exercises.map((ex) => ({ key: `e-${ex.id}`, ex }))).draw(false);
  renderExercises();
  renderPresets();
}

async function load() {
  data = await api('GET', 'data');
  // De app is bijgewerkt terwijl deze pagina openstond.
  if (data.status.version !== document.documentElement.dataset.version && !$('dialog[open]')) return location.reload();
  renderData();
}

function connect() {
  const url = new URL('ws', location.href);
  url.protocol = url.protocol.replace('http', 'ws');
  ws = new WebSocket(url);
  ws.onopen = run(load);
  ws.onmessage = run(async (e) => {
    const msg = JSON.parse(e.data);
    if (msg.type === 'error') throw new Error(msg.message);
    if (msg.type === 'data') return load();
    if (!data) return;
    if (msg.type === 'exercises') {
      data.exerciseState = msg.state;
      return renderExercises();
    }
    Object.assign(data, msg.type === 'state' ? { state: msg.state } : { status: msg.status });
    if (msg.type === 'state') renderState();
    else renderStatus();
  });
  ws.onclose = () => setTimeout(connect, 2000);
}

function showTab(name) {
  document.querySelectorAll('[data-tab]').forEach((b) => b.setAttribute('aria-selected', b.dataset.tab === name));
  document.querySelectorAll('[data-panel]').forEach((p) => (p.hidden = p.dataset.panel !== name));
}

// ---- bediening ----
$('#tabs').addEventListener('click', (e) => e.target.dataset.tab && showTab(e.target.dataset.tab));
$('#filter').onchange = renderPresets;
$('#new-preset').onclick = run(() => chooseDevice('Nieuwe preset', (d) => editPreset(d)));
$('#new-playlist').onclick = run(() => chooseDevice('Nieuwe afspeellijst', (d) => editPlaylist(d)));
$('#new-exercise').onclick = run(newExercise);
$('#new-device').onclick = addDevice;
$('#all-off').onclick = run(() => api('POST', 'off'));

initTables();
showTab('presets');
connect();
