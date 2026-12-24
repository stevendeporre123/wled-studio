'use strict';
const { EventEmitter } = require('node:events');
const path = require('node:path');
const { JsonFile } = require('./store');
const { Device, sleep } = require('./device');
const { cleanState } = require('./wled');

const OFF_NAME = 'Uit';

class UserError extends Error {
  constructor(message, statusCode = 409) {
    super(message);
    this.statusCode = statusCode;
  }
}

/**
 * Beheert de WLED-toestellen en hun presets. De presets zelf staan op de toestellen.
 * Events: 'data' (toestellen of presets gewijzigd) en 'state' (toestand gewijzigd).
 */
class Studio extends EventEmitter {
  constructor({ dataDir, log = console, retryMs }) {
    super();
    this.log = log;
    this.retryMs = retryMs;
    this.config = new JsonFile(path.join(dataDir, 'studio.json'), { devices: [], timers: [] });
    // Laatst gekende presets, zodat entiteiten blijven bestaan als een toestel tijdelijk uit staat.
    this.runtime = new JsonFile(path.join(dataDir, 'runtime.json'), { cache: {}, published: [], removed: [] });
    this.connections = new Map();
  }

  start() {
    for (const d of this.config.data.devices) this.#connect(d);
  }

  stop() {
    for (const c of this.connections.values()) c.close();
    this.runtime.flush();
  }

  #connect({ id, host }) {
    this.connections.get(id)?.close();
    const conn = new Device(host, { log: this.log, retryMs: this.retryMs });
    this.connections.set(id, conn);
    conn.on('state', () => {
      if (conn.online && conn.info.mac.toLowerCase() !== id) {
        // Het IP-adres werd intussen aan een ander toestel gegeven.
        conn.online = false;
        conn.error = `op ${host} antwoordt een ander WLED-toestel; zoek opnieuw`;
      }
      this.emit('state');
    });
    conn.on('presets', () => {
      if (conn.info.mac.toLowerCase() !== id) return;
      this.runtime.data.cache[id] = { name: conn.info.name, info: this.#summary(conn.info), presets: conn.presets };
      this.runtime.saveSoon();
      this.emit('data');
    });
    conn.connect();
    return conn;
  }

  #summary(info) {
    return {
      ver: info.ver, count: info.leds.count, maxseg: info.leds.maxseg, rgbw: !!info.leds.rgbw, matrix: info.leds.matrix ?? null, arch: info.arch,
    };
  }

  // ---- toestellen ----
  #conn(id, needOnline = true) {
    const conn = this.connections.get(id);
    if (!conn) throw new UserError('Toestel niet gevonden', 404);
    if (needOnline && !conn.online) throw new UserError(`"${this.runtime.data.cache[id]?.name ?? conn.host}" is niet bereikbaar`);
    return conn;
  }

  async addDevice(host) {
    const probe = new Device(host, { log: this.log });
    let info;
    try {
      info = await probe.request('/json/info');
    } catch (err) {
      throw new UserError(err.message);
    }
    if (!info.mac || !info.leds) throw new UserError(`${host} is geen WLED-toestel`);
    const id = info.mac.toLowerCase();
    const known = this.config.data.devices.find((d) => d.id === id);
    if (known?.host === host) throw new UserError(`"${info.name}" staat al in de lijst`);
    if (known) known.host = host; // zelfde toestel op een nieuw adres
    else this.config.data.devices.push({ id, host });
    this.config.save();
    this.#connect({ id, host });
    this.emit('data');
    return { id, name: info.name };
  }

  removeDevice(id) {
    const used = this.config.data.timers.find((t) => t.strips.some((s) => s.device === id));
    if (used) throw new UserError(`Dit toestel zit nog in de oefening "${used.name}"`);
    this.#conn(id, false).close();
    this.connections.delete(id);
    this.config.data.devices = this.config.data.devices.filter((d) => d.id !== id);
    this.config.save();
    delete this.runtime.data.cache[id];
    this.runtime.saveSoon();
    this.emit('data');
  }

  /** Past adressen aan van gekende toestellen die via DHCP verhuisd zijn. */
  applyDiscovery(found) {
    let moved = false;
    for (const f of found) {
      const known = this.config.data.devices.find((d) => d.id === f.mac);
      f.known = !!known;
      if (!known || known.host === f.ip || this.connections.get(known.id).online) continue;
      known.host = f.ip;
      this.#connect(known);
      moved = true;
    }
    if (moved) {
      this.config.save();
      this.emit('data');
    }
    return found;
  }

  devices() {
    return this.config.data.devices.map(({ id, host }) => {
      const cache = this.runtime.data.cache[id];
      return { id, host, name: cache?.name ?? host, info: cache?.info ?? null, presets: cache?.presets ?? [], loaded: !!cache };
    });
  }

  /** Beknopte toestand per toestel. active is een preset- of afspeellijstnummer, of null. */
  state() {
    return Object.fromEntries([...this.connections].map(([id, c]) => {
      const s = c.state;
      const active = !s ? null : s.pl > 0 ? s.pl : s.ps > 0 ? s.ps : null;
      return [id, { online: c.online, error: c.error, on: !!s?.on, bri: s?.bri ?? 0, active, external: c.info?.live ? c.info.lm || 'live' : null }];
    }));
  }

  library(id) {
    return this.#conn(id).loadLibrary();
  }

  // ---- bediening ----
  setLight(id, { on, bri }) {
    return this.#conn(id).send(cleanState({ on, bri }));
  }

  async allOff() {
    const online = [...this.connections.values()].filter((c) => c.online);
    await Promise.all(online.map((c) => c.send({ on: false })));
  }

  #preset(id, pid) {
    const preset = this.runtime.data.cache[id]?.presets.find((p) => p.id === pid);
    if (!preset) throw new UserError('Preset niet gevonden', 404);
    return preset;
  }

  activate(id, pid) {
    const conn = this.#conn(id);
    // Een preset zonder bewaarde helderheid zet een gedoofde strip niet vanzelf aan.
    const wake = this.#preset(id, pid).on === false ? {} : { on: true };
    // WLED negeert een preset die al als stap van een afspeellijst actief is; een effect instellen stopt de lijst eerst.
    const { pl, seg } = conn.state;
    if (pl >= 0 && pl !== pid && seg.length) wake.seg = [{ id: seg[0].id, fx: seg[0].fx }];
    return conn.send({ ...wake, ps: pid });
  }

  // ---- bewerken ----
  live(id, state) {
    return this.#conn(id).send(cleanState(state));
  }

  snapshot(id) {
    return this.#conn(id).getState();
  }

  /** Vult aan met de segmenten die moeten verdwijnen. */
  async #withRemovals(conn, state) {
    const now = await conn.getState();
    const extra = now.seg.filter((s) => !state.seg.some((x) => x.id === s.id)).map((s) => ({ id: s.id, stop: 0 }));
    return { ...state, seg: [...state.seg, ...extra] };
  }

  async restore(id, before) {
    const conn = this.#conn(id);
    if (before.pl > 0) return conn.request('/json/state', { on: before.on, bri: before.bri, ps: before.pl });
    const state = await this.#withRemovals(conn, cleanState({ ...before, seg: before.seg.map((s) => ({ n: '', ...s })) }));
    await conn.request('/json/state', { ...state, tt: 3, ...(before.ps > 0 ? { pd: before.ps } : {}) });
  }

  #freeSlot(presets) {
    for (let i = 1; i <= 250; i++) if (!presets.some((p) => p.id === i)) return i;
    throw new UserError('Alle 250 presetplaatsen van dit toestel zijn bezet');
  }

  #checkName(name, pid, presets) {
    name = name.trim();
    if (!name) throw new UserError('Geef een naam', 400);
    if (Buffer.byteLength(name) > 32) throw new UserError('WLED bewaart namen tot 32 tekens. Kies een kortere naam.', 400);
    if (name.toLowerCase() === OFF_NAME.toLowerCase()) throw new UserError(`"${OFF_NAME}" is gereserveerd om het toestel te doven`);
    const clash = presets.some((p) => p.id !== pid && p.name.toLowerCase() === name.toLowerCase());
    if (clash) throw new UserError(`Op dit toestel bestaat al een preset met de naam "${name}"`);
    return name;
  }

  /** WLED bewaart op de achtergrond: lees terug tot de preset er echt staat. */
  async #confirm(conn, check, message) {
    for (let i = 0; i < 10; i++) {
      await sleep(300);
      if (check(await conn.loadPresets())) return;
    }
    throw new UserError(message);
  }

  async #store(id, pid, { name, show, body, matches }) {
    const conn = this.#conn(id);
    const presets = await conn.loadPresets();
    const old = pid === undefined ? null : presets.find((p) => p.id === pid);
    if (pid !== undefined && !old) throw new UserError('Preset niet gevonden', 404);
    name = this.#checkName(name, pid, presets);
    const slot = pid ?? this.#freeSlot(presets);
    const before = show ? null : await conn.getState();
    const payload = await body(conn);
    try {
      await conn.request('/json/state', {
        ...payload, psave: slot, n: name, ...(old?.ql ? { ql: old.ql } : {}), time: Math.floor(Date.now() / 1000),
      });
      await this.#confirm(conn, (list) => {
        const p = list.find((x) => x.id === slot);
        return p?.name === name && matches(p);
      }, 'WLED heeft de preset niet bewaard. Misschien is het geheugen van het toestel vol.');
    } finally {
      if (before) await this.restore(id, before);
    }
    if (show) {
      await conn.request('/json/state', { ps: slot });
      await sleep(300); // WLED laadt een preset pas na het antwoord; een volgende wijziging mag er niet door overschreven worden
    }
    return { id: slot };
  }

  savePreset(id, { name, state, ib, sb, show }, pid) {
    const clean = cleanState(state);
    if (!clean.seg?.length) throw new UserError('Een preset heeft minstens één segment nodig', 400);
    return this.#store(id, pid, {
      name, show,
      body: async (conn) => ({ ...await this.#withRemovals(conn, clean), tt: 0, ib, sb }),
      matches: (p) => p.type === 'preset' && p.ib === ib && p.sb === sb
        && clean.seg.every((s) => p.state.seg.some((x) => x.id === s.id && ['fx', 'sx', 'ix'].every((k) => s[k] === undefined || x[k] === s[k]))),
    });
  }

  /** Bewaart een preset op naam, bv. vanuit Home Assistant: bestaat de naam al, dan wordt die preset vervangen. */
  async putPreset(id, { name, state, ib = true, sb = false, show = false }) {
    if (typeof name !== 'string') throw new UserError('Geef een naam', 400);
    const same = (await this.#conn(id).loadPresets()).find((p) => p.name.toLowerCase() === name.trim().toLowerCase());
    if (same && same.type !== 'preset') throw new UserError(`"${same.name}" bestaat al en is geen gewone preset`);
    return this.savePreset(id, { name, state, ib: !!ib, sb: !!sb, show: !!show }, same?.id);
  }

  savePlaylist(id, { name, playlist, show }, pid) {
    return this.#store(id, pid, {
      name, show,
      body: async (conn) => {
        const missing = playlist.ps.find((n) => !conn.presets.some((p) => p.id === n && n !== pid));
        if (missing) throw new UserError('De afspeellijst verwijst naar een preset die niet (meer) bestaat');
        return { playlist, on: true, o: true };
      },
      matches: (p) => p.type === 'playlist' && p.playlist.ps.join() === playlist.ps.join() && p.playlist.dur.join() === playlist.dur.join(),
    });
  }

  async deletePreset(id, pid) {
    const conn = this.#conn(id);
    const presets = await conn.loadPresets();
    const user = presets.find((p) => p.type === 'playlist' && p.id !== pid && (p.playlist.ps.includes(pid) || p.playlist.end === pid));
    if (user) throw new UserError(`Deze preset zit nog in de afspeellijst "${user.name}"`);
    await conn.request('/json/state', { pdel: pid });
    await this.#confirm(conn, (list) => !list.some((p) => p.id === pid), 'WLED heeft de preset niet verwijderd');
  }
}

module.exports = { Studio, UserError, OFF_NAME };
