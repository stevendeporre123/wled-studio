'use strict';
const { EventEmitter } = require('node:events');
const WebSocket = require('ws');
const { parsePresets, parseEffects, parsePalettes } = require('./wled');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const WS_LIMIT = 500; // een ESP8266 aanvaardt geen grotere berichten in één keer

/**
 * Verbinding met één WLED-toestel.
 * Events: 'state' (toestand of bereikbaarheid), 'presets' (presets of naam gewijzigd) en 'frame' (live beeld).
 */
class Device extends EventEmitter {
  constructor(host, { log = console, retryMs = 5000 } = {}) {
    super();
    this.host = host;
    this.log = log;
    this.retryMs = retryMs;
    this.online = false;
    this.error = null;
    this.state = null;
    this.info = null;
    this.presets = null;
    this.library = null;
    this.queue = Promise.resolve();
    this.viewers = 0;
  }

  // ---- HTTP: één verzoek tegelijk, want een ESP heeft maar één JSON-buffer ----
  request(path, body) {
    const next = this.queue.then(() => this.#fetch(path, body));
    this.queue = next.catch(() => {});
    return next;
  }

  async #fetch(path, body) {
    let error;
    for (let attempt = 0; attempt < 4; attempt++) {
      if (attempt) await sleep(250 * attempt);
      let res;
      try {
        res = await fetch(`http://${this.host}${path}`, {
          method: body ? 'POST' : 'GET',
          headers: body ? { 'content-type': 'application/json' } : {},
          body: body ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(8000),
        });
      } catch (err) {
        error = new Error(`${this.host} antwoordt niet`);
        error.cause = err;
        continue;
      }
      const text = await res.text().catch(() => '');
      if (res.status === 503) { // buffer bezet
        error = new Error(`${this.host} is even bezet`);
        continue;
      }
      if (res.status === 404 && path.startsWith('/presets.json')) return {};
      if (!res.ok) throw new Error(`${this.host} weigert het verzoek (HTTP ${res.status})`);
      try {
        return JSON.parse(text);
      } catch {
        error = new Error(path.startsWith('/presets.json')
          ? `Het presetbestand op ${this.host} is onleesbaar`
          : `${this.host} geeft geen geldig WLED-antwoord op ${path} (${text.length} tekens)`);
        if (body) throw error;
        // Een drukke ESP breekt een antwoord soms halverwege af; opnieuw lezen kan geen kwaad.
      }
    }
    throw error;
  }

  send(state) {
    const text = JSON.stringify(state);
    if (this.ws?.readyState === WebSocket.OPEN && Buffer.byteLength(text) <= WS_LIMIT) {
      this.ws.send(text);
      return Promise.resolve();
    }
    return this.request('/json/state', state);
  }

  getState() {
    return this.request('/json/state');
  }

  // ---- WebSocket: toestand en live beeld ----
  connect() {
    if (this.closed) return;
    const ws = new WebSocket(`ws://${this.host}/ws`, { handshakeTimeout: 8000, perMessageDeflate: false });
    this.ws = ws;
    let lastSeen = Date.now();
    let lastFrame = 0;
    let beat;
    ws.on('open', () => {
      lastSeen = Date.now();
      beat = setInterval(() => {
        if (Date.now() - lastSeen > 25000) return ws.terminate();
        if (Date.now() - lastSeen > 8000) ws.send('p');
        // Een andere kijker (bv. de WLED-pagina) kan het beeld overnemen; vraag het daarna opnieuw.
        if (this.viewers && Date.now() - lastFrame > 4000) ws.send('{"lv":true}');
      }, 4000);
      if (this.viewers) ws.send('{"lv":true}');
    });
    ws.on('message', (data, isBinary) => {
      lastSeen = Date.now();
      if (isBinary) {
        if (data[0] === 0x4c) {
          lastFrame = lastSeen;
          this.emit('frame', data);
        }
        return;
      }
      let msg;
      try {
        msg = JSON.parse(data);
      } catch {
        return; // "pong"
      }
      if (msg.state && msg.info) this.#update(msg);
    });
    ws.on('error', (err) => {
      this.error = err.code === 'ECONNREFUSED' ? 'verbinding geweigerd' : 'niet bereikbaar op het netwerk';
    });
    ws.on('close', () => {
      clearInterval(beat);
      if (this.closed || this.ws !== ws) return;
      const changed = this.online;
      this.online = false;
      this.error ??= 'verbinding verbroken';
      if (changed) this.log.warn(`WLED ${this.host}: ${this.error}`);
      this.emit('state');
      this.timer = setTimeout(() => this.connect(), this.retryMs);
    });
  }

  #update({ state, info }) {
    const first = !this.online;
    const renamed = this.info?.name !== info.name;
    const presetsChanged = first || this.info?.fs?.pmt !== info.fs?.pmt;
    this.state = state;
    this.info = info;
    this.online = true;
    this.error = null;
    if (first) this.log.info(`WLED ${this.host}: verbonden met "${info.name}" (${info.ver})`);
    this.emit('state');
    if (renamed && this.presets) this.emit('presets');
    if (presetsChanged) this.loadPresets().catch((err) => this.log.warn(err.message));
  }

  async loadPresets() {
    const presets = parsePresets(await this.request('/presets.json'));
    const changed = JSON.stringify(presets) !== JSON.stringify(this.presets);
    this.presets = presets;
    if (changed) this.emit('presets');
    return presets;
  }

  /** Effecten en paletten; blijft bewaard tot de firmware of de eigen paletten veranderen. */
  loadLibrary() {
    const { ver, fxcount, palcount, cpalcount } = this.info ?? {};
    const key = [ver, fxcount, palcount, cpalcount].join();
    if (this.library?.key !== key) {
      const promise = this.#readLibrary();
      this.library = { key, promise };
      promise.catch(() => (this.library = null));
    }
    return this.library.promise;
  }

  async #readLibrary() {
    const names = await this.request('/json/eff');
    const fxdata = await this.request('/json/fxdata');
    const palettes = await this.request('/json/pal');
    const colors = {};
    for (let page = 0, last = 0; page <= last; page++) {
      const part = await this.request(`/json/palx?page=${page}`);
      last = Math.min(part.m ?? 0, 100);
      Object.assign(colors, part.p);
    }
    return { effects: parseEffects(names, fxdata), palettes: parsePalettes(palettes, colors) };
  }

  /** Zet het live beeld aan zolang er minstens één kijker is. */
  watch(delta) {
    const before = this.viewers;
    this.viewers += delta;
    if (!before !== !this.viewers && this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ lv: this.viewers > 0 }));
  }

  close() {
    this.closed = true;
    clearTimeout(this.timer);
    this.ws?.terminate();
  }
}

module.exports = { Device, sleep };
