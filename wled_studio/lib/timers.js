'use strict';
const dgram = require('node:dgram');
const { randomBytes } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { UserError } = require('./studio');
const { slug } = require('./slug');
const { timerFrame } = require('../public/timer');

const TICK = 50; // ms tussen twee berekende beelden
const REPEAT = 250; // een ongewijzigd beeld toch herhalen: UDP-pakketten kunnen verloren gaan
const HOLD = 2; // seconden waarna WLED zelf naar de vorige stand terugkeert als de app wegvalt
const LEDS_PER_PACKET = 489;

/** Zet een beeld om naar WLED-pakketten (DNRGB: met startled, dus ook geschikt voor lange strips). */
function packets(frame) {
  const out = [];
  for (let led = 0; led * 3 < frame.length; led += LEDS_PER_PACKET) {
    out.push(Buffer.concat([Buffer.from([4, HOLD, led >> 8, led & 255]), frame.subarray(led * 3, (led + LEDS_PER_PACKET) * 3)]));
  }
  return out;
}

/**
 * Timers tekenen rechtstreeks op de leds via de realtime-modus van WLED. De stand van het toestel zelf
 * verandert niet, dus na de timer toont het vanzelf weer wat het ervoor deed.
 * Events: 'data' (timers gewijzigd) en 'state' (verloop gewijzigd).
 */
class Timers extends EventEmitter {
  constructor(studio, log = console) {
    super();
    this.studio = studio;
    this.log = log;
    this.runs = new Map();
    this.errors = new Map();
    // De naam in de entiteit-ID's ligt vast vanaf het aanmaken: Home Assistant hernoemt een entiteit niet mee.
    for (const t of this.list()) t.slug ??= slug(t.name);
    this.socket = dgram.createSocket('udp4');
    this.socket.on('error', (err) => this.log.warn(`Timer: ${err.message}`));
    this.socket.unref();
  }

  list() {
    return this.studio.config.data.timers;
  }

  #get(id) {
    const timer = this.list().find((t) => t.id === id);
    if (!timer) throw new UserError('Timer niet gevonden', 404);
    return timer;
  }

  #changed() {
    this.studio.config.save();
    this.emit('data');
  }

  save(input, id) {
    const timer = { ...input, name: input.name.trim() };
    if (this.list().some((t) => t.id !== id && t.name.toLowerCase() === timer.name.toLowerCase())) {
      throw new UserError(`Er bestaat al een timer met de naam "${timer.name}"`);
    }
    for (const s of timer.strips) {
      if (!this.studio.connections.has(s.device)) throw new UserError('Een gekozen toestel bestaat niet meer', 400);
      if (s.stop !== null && s.stop <= s.start) throw new UserError('"Tot led" moet hoger zijn dan "van led"', 400);
    }
    if (id) Object.assign(this.#get(id), timer);
    else this.list().push({ id: (id = randomBytes(4).toString('hex')), slug: this.#freeSlug(timer.name), ...timer });
    this.#changed();
    return { id };
  }

  #freeSlug(name) {
    const base = slug(name);
    let free = base;
    for (let i = 2; this.list().some((t) => t.slug === free); i++) free = `${base}_${i}`;
    return free;
  }

  setSeconds(id, seconds) {
    if (!Number.isInteger(seconds) || seconds < 1 || seconds > 3600) throw new UserError('Kies een duur van 1 tot 3600 seconden', 400);
    this.#get(id).seconds = seconds;
    this.#changed();
  }

  remove(id) {
    this.#get(id);
    this.stop(id);
    this.errors.delete(id);
    this.studio.config.data.timers = this.list().filter((t) => t.id !== id);
    this.#changed();
  }

  /** Verloop per timer: phase is idle, run of end. */
  state() {
    return Object.fromEntries(this.list().map(({ id }) => {
      const run = this.runs.get(id);
      return [id, { phase: run?.phase ?? 'idle', remaining: run?.remaining ?? 0, error: this.errors.get(id) ?? null }];
    }));
  }

  start(id) {
    const timer = structuredClone(this.#get(id));
    const devices = [...new Set(timer.strips.map((s) => s.device))];
    const conns = devices.map((d) => this.studio.connections.get(d)).filter((c) => c?.online);
    if (!conns.length) throw new UserError('Geen enkele strip van deze timer is bereikbaar');
    // Opnieuw starten begint van voren af aan; een andere timer op dezelfde strip maakt plaats.
    for (const [other, run] of this.runs) if (other === id || run.conns.some((c) => conns.includes(c))) this.#end(other, conns);
    this.errors.delete(id);
    const run = { timer, conns, began: performance.now(), phase: 'run', remaining: timer.seconds, last: new Map() };
    this.runs.set(id, run);
    for (const c of conns) if (c.state.lor) c.send({ lor: 0 }).catch((err) => this.log.warn(err.message));
    run.interval = setInterval(() => this.#tick(id, run), TICK);
    run.check = setTimeout(() => this.#verify(id, run), 1000);
    this.#tick(id, run);
    this.emit('state');
  }

  #tick(id, run) {
    const { timer } = run;
    const t = (performance.now() - run.began) / 1000;
    if (t >= timer.seconds + (timer.end === 'none' ? 0 : timer.endSeconds)) return this.stop(id);
    for (const conn of run.conns) this.#draw(run, conn, t);
    const remaining = Math.max(0, Math.ceil(timer.seconds - t));
    const phase = t < timer.seconds ? 'run' : 'end';
    if (remaining === run.remaining && phase === run.phase) return;
    Object.assign(run, { remaining, phase });
    this.emit('state');
  }

  #draw(run, conn, t) {
    const count = conn.info.leds.count;
    const frame = new Uint8Array(count * 3);
    for (const s of run.timer.strips) {
      if (this.studio.connections.get(s.device) !== conn) continue;
      const n = Math.min(s.stop ?? count, count) - s.start;
      if (n <= 0) continue;
      const part = timerFrame(run.timer, n, t);
      for (let i = 0; i < n; i++) frame.set(part.subarray(i * 3, i * 3 + 3), (s.start + (s.rev ? n - 1 - i : i)) * 3);
    }
    const last = run.last.get(conn);
    const now = performance.now();
    if (last && now - last.at < REPEAT && Buffer.compare(last.frame, frame) === 0) return;
    run.last.set(conn, { frame, at: now });
    for (const p of packets(frame)) this.#send(conn, p);
  }

  #send(conn, packet) {
    this.socket.send(packet, conn.info.udpport ?? 21324, conn.host.split(':')[0], (err) => {
      if (err) this.log.warn(`Timer naar ${conn.host}: ${err.message}`);
    });
  }

  /** UDP geeft geen antwoord, dus vraag WLED of het de timer echt toont. */
  async #verify(id, run) {
    for (const conn of run.conns) {
      const info = await conn.request('/json/info').catch(() => null);
      if (this.runs.get(id) !== run) return;
      if (info && !info.live) {
        this.errors.set(id, `"${info.name}" toont de timer niet. Zet in WLED bij Config, Sync Interfaces "Receive UDP realtime" aan.`);
        this.log.warn(this.errors.get(id));
        this.emit('state');
      }
    }
  }

  /** Stopt een timer. Strips in keep worden meteen door een andere timer overgenomen. */
  #end(id, keep = []) {
    const run = this.runs.get(id);
    if (!run) return;
    clearInterval(run.interval);
    clearTimeout(run.check);
    this.runs.delete(id);
    for (const conn of run.conns) if (!keep.includes(conn)) this.#send(conn, Buffer.from([4, 0]));
  }

  stop(id) {
    this.#get(id);
    if (!this.runs.has(id)) return;
    this.#end(id);
    this.emit('state');
  }

  stopAll() {
    for (const id of [...this.runs.keys()]) this.stop(id);
  }
}

module.exports = { Timers, packets };
