'use strict';
const dgram = require('node:dgram');
const { randomBytes } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { UserError } = require('./studio');
const { slug } = require('./slug');
const { DEFAULTS, exerciseFrame, reactLevels, zoneOf, newPacer, movePacer, parseColor } = require('../public/exercise');

const TICK = 25; // ms tussen twee berekende beelden
const REPEAT = 250; // een ongewijzigd beeld toch herhalen: UDP-pakketten kunnen verloren gaan
/** Kortste tijd (ms) tussen twee beelden: een lange strip heeft zelf ongeveer 0,03 ms per led nodig om te verversen. */
const spacing = (leds) => Math.max(20, 5 + leds * 0.035);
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

const wholeNumber = (value, min, max, what) => {
  if (typeof value === 'string' && value.trim() === '') value = NaN;
  value = Math.round(Number(value));
  if (!(value >= min && value <= max)) throw new UserError(`${what} moet tussen ${min} en ${max} liggen`, 400);
  return value;
};

const tenth = (value, min, max, what) => {
  value = Math.round(Number(value) * 10) / 10;
  if (!(value >= min && value <= max)) throw new UserError(`${what} moet tussen ${min} en ${max} liggen`, 400);
  return value;
};

/**
 * Oefeningen (timer, teller, reactie, hartslag, aan/uit, pacer) tekenen rechtstreeks op de leds via de realtime-modus van WLED.
 * De stand van het toestel zelf verandert niet, dus daarna toont het vanzelf weer wat het ervoor deed.
 * Events: 'data' (oefeningen gewijzigd) en 'state' (verloop gewijzigd).
 */
class Exercises extends EventEmitter {
  constructor(studio, log = console) {
    super();
    this.studio = studio;
    this.log = log;
    this.runs = new Map();
    this.errors = new Map();
    this.bpm = new Map();
    this.results = new Map(); // laatste resultaat van een aan/uit-oefening of pacer; blijft staan tot de volgende start
    this.last = new Map(); // laatst gestuurde beeld per toestel
    // De naam in de entiteit-ID's ligt vast vanaf het aanmaken: Home Assistant hernoemt een entiteit niet mee.
    studio.config.data.timers = this.list().map((ex) => ({ ...DEFAULTS, ...ex, slug: ex.slug ?? slug(ex.name) }));
    this.socket = dgram.createSocket('udp4');
    this.socket.on('error', (err) => this.log.warn(`Oefening: ${err.message}`));
    this.socket.unref();
  }

  /** Staan in de instellingen onder "timers", de eerste soort die er was. */
  list() {
    return this.studio.config.data.timers;
  }

  #get(id) {
    const ex = this.list().find((t) => t.id === id);
    if (!ex) throw new UserError('Oefening niet gevonden', 404);
    return ex;
  }

  #changed() {
    this.studio.config.save();
    this.emit('data');
  }

  // ---- beheer ----
  save(input, id) {
    const ex = { ...DEFAULTS, ...input, name: input.name.trim() };
    if (this.list().some((t) => t.id !== id && t.name.toLowerCase() === ex.name.toLowerCase())) {
      throw new UserError(`Er bestaat al een oefening met de naam "${ex.name}"`);
    }
    for (const s of ex.strips) {
      if (!this.studio.connections.has(s.device)) throw new UserError('Een gekozen toestel bestaat niet meer', 400);
      if (s.stop !== null && s.stop <= s.start) throw new UserError('"Tot led" moet hoger zijn dan "van led"', 400);
    }
    if (id) {
      const old = this.#get(id);
      if (old.kind !== ex.kind) throw new UserError('De soort van een oefening ligt vast', 400);
      Object.assign(old, ex);
    } else this.list().push({ id: (id = randomBytes(4).toString('hex')), slug: this.#freeSlug(ex.name), ...ex });
    this.#changed();
    return { id };
  }

  #freeSlug(name) {
    const base = slug(name);
    let free = base;
    for (let i = 2; this.list().some((t) => t.slug === free); i++) free = `${base}_${i}`;
    return free;
  }

  remove(id) {
    this.#get(id);
    this.stop(id);
    for (const map of [this.errors, this.bpm, this.results]) map.delete(id);
    this.studio.config.data.timers = this.list().filter((t) => t.id !== id);
    this.#changed();
  }

  // ---- bediening ----
  /** Eén ingang voor de browser en voor Home Assistant. */
  command(id, name, value) {
    const { kind } = this.#get(id);
    const commands = {
      start: () => this.start(id),
      stop: () => this.stop(id),
      ...(kind === 'timer' && { seconds: () => this.setSeconds(id, value) }),
      ...(['counter', 'tap'].includes(kind) && { goal: () => this.#set(id, 'goal', wholeNumber(value, 1, 1000, 'Het aantal')) }),
      ...(kind === 'counter' && { count: () => this.count(id) }),
      ...(kind === 'pacer' && { speed: () => this.setSpeed(id, value) }),
      ...(kind === 'react' && { trigger: () => this.start(id) }),
      ...(kind === 'heart' && { bpm: () => this.setBpm(id, value) }),
      ...(kind === 'tap' && { hit: () => this.hit(id, value === undefined || value === 'PRESS' ? null : wholeNumber(value, 1, 16, 'Het nummer')) }),
    };
    if (!Object.hasOwn(commands, name) || !commands[name]) throw new UserError(`Onbekende opdracht "${name}"`, 400);
    return commands[name]();
  }

  #set(id, key, value) {
    this.#get(id)[key] = value;
    this.#changed();
  }

  setSeconds(id, value) {
    this.#set(id, 'seconds', wholeNumber(value, 1, 3600, 'De duur'));
  }

  /** Starttempo van de pacer in km/u, op 0,1 nauwkeurig. */
  setSpeed(id, value) {
    this.#set(id, 'speed', tenth(value, 1, 25, 'Het tempo'));
  }

  setBpm(id, value) {
    this.#get(id);
    this.bpm.set(id, wholeNumber(value, 0, 250, 'De hartslag'));
    this.emit('state');
  }

  count(id) {
    if (!this.runs.has(id)) this.start(id); // de eerste tel start de teller vanzelf
    this.#advance(this.runs.get(id));
  }

  /** Knop bij een aan/uit-oefening. number is het nummer van de strip (vanaf 1), of null voor "de strip die nu aan is". */
  hit(id, number = null) {
    this.#get(id);
    const run = this.runs.get(id);
    if (!run || run.target === null || (number !== null && number - 1 !== run.target)) return;
    const result = this.results.get(id);
    result.times.push((performance.now() - run.litAt) / 1000);
    run.target = null;
    run.nextAt = performance.now() + run.ex.pause * 1000;
    this.#advance(run);
  }

  #advance(run) {
    if (run.phase !== 'run') return;
    run.count++;
    if (run.count >= run.ex.goal) this.#finish(run);
    this.#draw();
    this.emit('state');
  }

  #finish(run) {
    Object.assign(run, { phase: 'end', remaining: 0, endedAt: performance.now(), target: null });
  }

  /** Verloop per oefening: phase is idle, run of end. */
  state() {
    return Object.fromEntries(this.list().map((ex) => {
      const run = this.runs.get(ex.id);
      const times = this.results.get(ex.id)?.times ?? [];
      const bpm = this.bpm.get(ex.id) ?? 0;
      return [ex.id, {
        phase: run?.phase ?? 'idle', remaining: run?.remaining ?? 0, count: run?.count ?? 0, error: this.errors.get(ex.id) ?? null,
        ...(ex.kind === 'heart' && { bpm, zone: zoneOf(bpm, ex.maxHr) }),
        ...(ex.kind === 'pacer' && this.#pacerResult(ex)),
        ...(ex.kind === 'tap' && {
          target: run?.target ?? null,
          reaction: times.length ? times.at(-1) : null,
          average: times.length ? times.reduce((a, b) => a + b, 0) / times.length : null,
        }),
      }];
    }));
  }

  #pacerResult({ id, speed, meters }) {
    const p = this.results.get(id)?.pacer;
    return { count: p?.lane ?? 0, level: p?.level ?? 0, speed: p?.speed ?? speed, distance: Math.round((p?.lane ?? 0) * (this.results.get(id)?.meters ?? meters)) };
  }

  // ---- verloop ----
  /** Ledbereiken van een oefening, als [toestel, van, tot, strip, nummer]. */
  #ranges(ex, conns) {
    return ex.strips.flatMap((strip, index) => {
      const conn = this.studio.connections.get(strip.device);
      if (!conns.includes(conn)) return [];
      const count = conn.info.leds.count;
      const stop = Math.min(strip.stop ?? count, count);
      return stop > strip.start ? [{ conn, start: strip.start, stop, strip, index }] : [];
    });
  }

  start(id) {
    const ex = structuredClone(this.#get(id));
    const devices = [...new Set(ex.strips.map((s) => s.device))];
    const conns = devices.map((d) => this.studio.connections.get(d)).filter((c) => c?.online);
    if (!conns.length) throw new UserError('Geen enkele strip van deze oefening is bereikbaar');
    const now = performance.now();
    const run = { id, ex, conns, ranges: this.#ranges(ex, conns), began: now, at: now, phase: 'run', remaining: ex.kind === 'timer' ? ex.seconds : 0, count: 0, beat: 0, target: null };
    if (!run.ranges.length) throw new UserError('De gekozen leds bestaan niet op dit toestel');
    if (ex.kind === 'tap') {
      run.nextAt = now;
      this.results.set(id, { times: [] });
    }
    if (ex.kind === 'pacer') {
      run.pacer = newPacer(ex);
      this.results.set(id, { pacer: run.pacer, meters: ex.meters });
    }
    // Opnieuw starten begint van voren af aan. Een andere oefening op dezelfde leds maakt plaats; een reactie komt er gewoon bovenop.
    this.runs.delete(id);
    if (ex.kind !== 'react') {
      const clash = (other) => other.ex.kind !== 'react' && other.ranges.some((a) => run.ranges.some((b) => a.conn === b.conn && a.start < b.stop && b.start < a.stop));
      for (const other of [...this.runs.values()]) if (clash(other)) this.runs.delete(other.id);
    }
    this.errors.delete(id);
    this.runs.set(id, run);
    for (const c of conns) if (c.state.lor) c.send({ lor: 0 }).catch((err) => this.log.warn(err.message));
    setTimeout(() => this.#verify(run), Math.min(1000, ex.kind === 'react' ? 400 : 1000)).unref();
    this.interval ??= setInterval(() => this.#tick(), TICK);
    this.#tick();
    this.emit('state');
  }

  #tick() {
    const now = performance.now();
    let changed = false;
    for (const run of [...this.runs.values()]) changed = this.#step(run, now) || changed;
    this.#draw();
    if (changed) this.emit('state');
  }

  /** Werkt de stand van één oefening bij; geeft terug of er iets te melden valt. */
  #step(run, now) {
    const { ex } = run;
    const t = (now - run.began) / 1000;
    if (run.phase === 'end') {
      if (ex.end !== 'none' && now - run.endedAt < ex.endSeconds * 1000) return false;
      this.runs.delete(run.id);
      return true;
    }
    if (ex.kind === 'react' && t >= ex.seconds) {
      this.runs.delete(run.id);
      return true;
    }
    if (ex.kind === 'timer') {
      const before = run.remaining;
      run.remaining = Math.max(0, Math.ceil(ex.seconds - t));
      if (t >= ex.seconds) this.#finish(run);
      return run.remaining !== before;
    }
    if (ex.kind === 'heart') {
      run.beat += ((now - run.at) / 60000) * (this.bpm.get(run.id) ?? 0);
      run.at = now;
    }
    if (ex.kind === 'pacer') {
      const { lane } = run.pacer;
      movePacer(ex, run.pacer, (now - run.at) / 1000);
      run.at = now;
      if (ex.lanes && run.pacer.lane >= ex.lanes) this.#finish(run);
      return run.pacer.lane !== lane;
    }
    if (ex.kind === 'tap' && run.target === null && now >= run.nextAt) {
      const choices = [...new Set(run.ranges.map((r) => r.index))].filter((i, _, all) => all.length === 1 || i !== run.previous);
      run.target = run.previous = choices[Math.floor(Math.random() * choices.length)];
      run.litAt = now;
      return true;
    }
    return false;
  }

  // ---- beeld ----
  /** Tekent per toestel alle lopende oefeningen in één beeld; reacties bovenaan. */
  #draw() {
    const now = performance.now();
    const layers = [...this.runs.values()].sort((a, b) => (a.ex.kind === 'react') - (b.ex.kind === 'react'));
    const frames = new Map();
    for (const run of layers) {
      const { ex, phase } = run;
      const s = { phase, t: (now - (phase === 'end' ? run.endedAt : run.began)) / 1000, count: run.count, bpm: this.bpm.get(run.id) ?? 0, beat: run.beat, target: run.target, pacer: run.pacer };
      if (phase === 'end' && ex.end === 'none') continue;
      for (const { conn, start, stop, strip, index } of run.ranges) {
        if (!frames.has(conn)) frames.set(conn, new Uint8Array(conn.info.leds.count * 3));
        const frame = frames.get(conn);
        const n = stop - start;
        const place = (i) => (start + (strip.rev ? n - 1 - i : i)) * 3;
        if (ex.kind === 'react') {
          const color = parseColor(ex.from);
          reactLevels(ex, n, s.t).forEach((level, i) => {
            for (let c = 0; c < 3; c++) frame[place(i) + c] = Math.round(frame[place(i) + c] * (1 - level) + color[c] * level);
          });
        } else {
          const part = exerciseFrame(ex, n, s, index);
          for (let i = 0; i < n; i++) frame.set(part.subarray(i * 3, i * 3 + 3), place(i));
        }
      }
    }
    for (const [conn, frame] of frames) {
      const last = this.last.get(conn);
      if (last && now - last.at < spacing(conn.info.leds.count)) continue; // volgt bij een volgende tik
      if (last && now - last.at < REPEAT && Buffer.compare(last.frame, frame) === 0) continue;
      this.last.set(conn, { frame, at: now });
      for (const p of packets(frame)) this.#send(conn, p);
    }
    for (const conn of [...this.last.keys()]) {
      if (frames.has(conn)) continue;
      this.last.delete(conn);
      this.#send(conn, Buffer.from([4, 0])); // geef de strip terug aan WLED
    }
    if (!this.runs.size) {
      clearInterval(this.interval);
      this.interval = null;
    }
  }

  #send(conn, packet) {
    this.socket.send(packet, conn.info.udpport ?? 21324, conn.host.split(':')[0], (err) => {
      if (err) this.log.warn(`Oefening naar ${conn.host}: ${err.message}`);
    });
  }

  /** UDP geeft geen antwoord, dus vraag WLED of het de oefening echt toont. */
  async #verify(run) {
    for (const conn of run.conns) {
      if (this.runs.get(run.id) !== run) return;
      const info = await conn.request('/json/info').catch(() => null);
      if (this.runs.get(run.id) !== run) return;
      if (info && !info.live) {
        this.errors.set(run.id, `"${info.name}" toont de oefening niet. Zet in WLED bij Config, Sync Interfaces "Receive UDP realtime" aan, en laat UDP-poort ${info.udpport ?? 21324} door als er een firewall tussen zit.`);
        this.log.warn(this.errors.get(run.id));
        this.emit('state');
      }
    }
  }

  stop(id) {
    this.#get(id);
    if (!this.runs.delete(id)) return;
    this.#draw();
    this.emit('state');
  }

  stopAll() {
    for (const id of [...this.runs.keys()]) this.stop(id);
  }
}

module.exports = { Exercises, packets };
