'use strict';
/** Soorten oefeningen en hun beeld. Gedeeld door de server (naar de leds) en de browser (voorbeeld in de editor). */
(() => {
  /** word komt in de naam van het apparaat en in de entiteit-ID's in Home Assistant. */
  const KINDS = {
    timer: { label: 'Timer', word: 'timer' },
    counter: { label: 'Teller', word: 'teller' },
    react: { label: 'Reactie op een gebeurtenis', word: 'reactie' },
    heart: { label: 'Hartslagzones', word: 'hartslag' },
    tap: { label: 'Aan/uit-oefening', word: 'aanuit' },
    pacer: { label: 'Pacer (shuttle run)', word: 'pacer' },
  };
  const DEFAULTS = {
    kind: 'timer', seconds: 30, goal: 10, mode: 'fill', color: 'time', from: '#00ff00', to: '#ff0000', smooth: false,
    end: 'blink', endSeconds: 5, effect: 'flash', maxHr: 190, heart: 'bar', pulse: true, pause: 1,
    meters: 10, speed: 8, stepSpeed: 0.5, stepSeconds: 60, lanes: 0,
  };
  // Onder zone 1, en dan zone 1 tot 5 (vanaf 50, 60, 70, 80 en 90 % van de maximale hartslag).
  const ZONES = ['#202020', '#c8c8c8', '#0050ff', '#00ff00', '#ff7000', '#ff0000'];

  const parse = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));

  /** Mengt twee kleuren zonder dat het midden donkerder wordt: groen naar rood gaat via helder geel. */
  function mix(a, b, f) {
    const c = a.map((v, i) => v + (b[i] - v) * f);
    const target = Math.max(...a) + (Math.max(...b) - Math.max(...a)) * f;
    const top = Math.max(...c);
    return c.map((v) => (top ? (v * target) / top : 0));
  }

  function rainbow(h) {
    const part = (shift) => 255 * Math.max(0, Math.min(1, Math.abs((((h + shift) % 1) * 6) - 3) - 1));
    return [part(0), part(2 / 3), part(1 / 3)];
  }

  const noise = (a, b) => {
    const x = Math.sin(a * 127.1 + b * 311.7) * 43758.5453;
    return x - Math.floor(x);
  };

  function zoneOf(bpm, maxHr) {
    const pct = Math.floor((bpm / maxHr) * 100 + 1e-9);
    return pct < 50 ? 0 : Math.min(5, Math.floor(pct / 10) - 4);
  }

  const COUNTDOWN = 3; // seconden aftellen voor de pacer vertrekt
  const newPacer = (ex) => ({ wait: COUNTDOWN, elapsed: 0, lane: 0, pos: 0, level: 1, speed: ex.speed, sinceTurn: 0 });

  /** Laat de pacer dt seconden verder lopen. Het tempo stijgt enkel bij een keerpunt, zoals bij een beeptest. */
  function movePacer(ex, p, dt) {
    const waited = Math.min(p.wait, dt);
    p.wait -= waited;
    dt -= waited;
    while (dt > 0 && !(ex.lanes && p.lane >= ex.lanes)) {
      const perSecond = p.speed / 3.6 / ex.meters; // deel van een baan per seconde
      const left = (1 - p.pos) / perSecond;
      const step = Math.min(dt, left);
      p.elapsed += step;
      p.sinceTurn += step;
      dt -= step;
      if (step < left) {
        p.pos += step * perSecond;
        continue;
      }
      p.lane++;
      p.pos = 0;
      p.sinceTurn = 0;
      if (ex.stepSpeed) {
        p.level = Math.floor(p.elapsed / ex.stepSeconds + 1e-9) + 1;
        p.speed = Math.min(30, ex.speed + (p.level - 1) * ex.stepSpeed);
      }
    }
    return p;
  }

  /** Helderheid (0 tot 1) per led van de pacer: een punt van ongeveer een halve meter met een staart erachter. */
  function pacerLevels(ex, n, p) {
    const out = new Float32Array(n);
    const back = p.lane % 2 === 1;
    const size = Math.max(2, (n * 0.5) / ex.meters);
    if (p.wait > 0) {
      if (p.wait % 1 > 0.5) out.fill(1, 0, Math.ceil(size));
      return out;
    }
    const head = p.pos * (n - 1);
    for (let i = 0; i < n; i++) {
      const behind = head - (back ? n - 1 - i : i);
      if (behind > -1) out[i] = behind < 0 ? 1 + behind : behind <= size ? 1 : Math.max(0, 0.5 * (1 - (behind - size) / size));
    }
    // Het uiteinde licht op bij het keren, zodat de trainee weet of die op tijd is.
    if (p.lane && p.sinceTurn < 0.3) {
      const end = Math.ceil(size * 2);
      out.fill(1, back ? Math.max(0, n - end) : 0, back ? n : end);
    }
    return out;
  }

  /** Dekking (0 tot 1) per led van een reactie, t seconden na de gebeurtenis. */
  function reactLevels(ex, n, t) {
    const out = new Float32Array(n);
    const p = t / ex.seconds;
    if (p >= 1) return out;
    for (let i = 0; i < n; i++) {
      if (ex.effect === 'wave') {
        const tail = Math.max(3, n / 4);
        const behind = p * (n + tail) - i; // afstand achter de kop van de golf
        out[i] = behind >= 0 && behind < tail ? 1 - behind / tail : 0;
      } else if (ex.effect === 'burst') {
        const reach = Math.min(1, p * 2) * (n / 2);
        out[i] = Math.abs(i + 0.5 - n / 2) <= Math.max(reach, 1) ? 1 - p : 0;
      } else out[i] = 1 - p;
    }
    return out;
  }

  /**
   * Kleuren (r, g, b per led) van strip nummer index met n leds.
   * s is de stand: phase (run of end), t (seconden sinds de start, of sinds het einde), count, bpm, beat, target en pacer.
   */
  function exerciseFrame(ex, n, s, index = 0) {
    const out = new Uint8Array(n * 3);
    const from = parse(ex.from);
    const single = ex.color === 'one' || ['tap', 'pacer'].includes(ex.kind);
    const to = parse(single ? ex.from : ex.to);
    const set = (i, c, level = 1) => out.set(c.map((v) => Math.round(v * level)), i * 3);

    if (s.phase === 'end') {
      for (let i = 0; i < n; i++) {
        if (ex.end === 'party') set(i, rainbow(i / Math.max(n, 20) + s.t / 2), noise(i, Math.floor(s.t * 8)) > 0.45 ? 1 : 0.08);
        else if (ex.end !== 'blink' || Math.floor(s.t * 4) % 2 === 0) set(i, to);
      }
      return out;
    }
    if (ex.kind === 'react') {
      reactLevels(ex, n, s.t).forEach((level, i) => set(i, from, level));
      return out;
    }
    if (ex.kind === 'pacer') {
      pacerLevels(ex, n, s.pacer).forEach((level, i) => set(i, from, level));
      return out;
    }
    if (ex.kind === 'tap') {
      if (s.target === index) for (let i = 0; i < n; i++) set(i, from);
      return out;
    }
    if (ex.kind === 'heart') {
      const zone = zoneOf(s.bpm, ex.maxHr);
      const level = ex.pulse && s.bpm ? 0.4 + 0.6 * Math.exp(-4 * (s.beat % 1)) : 1;
      const lit = ex.heart === 'bar' && zone ? Math.max(1, Math.round((n * zone) / 5)) : n;
      for (let i = 0; i < lit; i++) set(i, parse(ZONES[ex.heart === 'bar' && zone ? Math.min(zone, Math.floor((i * 5) / n) + 1) : zone]), level);
      return out;
    }

    // Timer en teller: een balk die groeit of krimpt.
    const total = ex.kind === 'counter' ? ex.goal : ex.seconds;
    const smooth = ex.kind === 'timer' && ex.smooth;
    const step = ex.kind === 'counter' ? s.count : smooth ? s.t : Math.floor(s.t);
    const f = Math.min(1, step / total);
    let lit = n * (ex.mode === 'fill' ? f : 1 - f);
    // Zijn er minder leds dan stappen, dan licht de volgende led geleidelijk op zodat elke stap zichtbaar blijft.
    if (!smooth && n >= total) lit = Math.round(lit);
    if (ex.mode === 'fill') lit = Math.max(lit, Math.min(n, 1)); // meteen zichtbaar dat de oefening loopt
    for (let i = 0; i < Math.ceil(lit); i++) {
      const at = ex.color === 'place' ? (n > 1 ? i / (n - 1) : 0) : f;
      set(i, mix(from, to, at), Math.min(1, lit - i));
    }
    return out;
  }

  const api = { KINDS, DEFAULTS, ZONES, exerciseFrame, reactLevels, zoneOf, newPacer, movePacer, parseColor: parse };
  if (typeof module !== 'undefined') module.exports = api;
  else Object.assign(window, api);
})();
