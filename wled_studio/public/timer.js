'use strict';
/** Beeld van een timer. Gedeeld door de server (naar de leds) en de browser (voorbeeld in de editor). */
(() => {
  const parse = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));

  /** Mengt twee kleuren zonder dat het midden donkerder wordt: groen naar rood gaat via helder geel. */
  function mix(a, b, f) {
    const c = a.map((v, i) => v + (b[i] - v) * f);
    const target = Math.max(...a) + (Math.max(...b) - Math.max(...a)) * f;
    const top = Math.max(...c);
    return c.map((v) => (top ? (v * target) / top : 0));
  }

  /**
   * Geeft de kleuren (r, g, b per led) van één strip met n leds op tijdstip t (in seconden).
   * Na de duur volgt het einde: knipperen of vol branden in de eindkleur.
   */
  function timerFrame(timer, n, t) {
    const out = new Uint8Array(n * 3);
    const from = parse(timer.from);
    const to = parse(timer.color === 'one' ? timer.from : timer.to);
    const set = (i, c, level = 1) => out.set(c.map((v) => Math.round(v * level)), i * 3);
    if (t >= timer.seconds) {
      const on = timer.end !== 'blink' || Math.floor((t - timer.seconds) * 4) % 2 === 0;
      if (on) for (let i = 0; i < n; i++) set(i, to);
      return out;
    }
    const f = (timer.smooth ? t : Math.floor(t)) / timer.seconds;
    let lit = n * (timer.mode === 'fill' ? f : 1 - f);
    // Zijn er minder leds dan seconden, dan licht de volgende led geleidelijk op zodat elke seconde zichtbaar blijft.
    if (!timer.smooth && n >= timer.seconds) lit = Math.round(lit);
    if (timer.mode === 'fill') lit = Math.max(lit, Math.min(n, 1)); // meteen zichtbaar dat de timer loopt
    for (let i = 0; i < Math.ceil(lit); i++) {
      const at = timer.color === 'place' ? (n > 1 ? i / (n - 1) : 0) : f;
      set(i, mix(from, to, at), Math.min(1, lit - i));
    }
    return out;
  }

  if (typeof module !== 'undefined') module.exports = { timerFrame };
  else window.timerFrame = timerFrame;
})();
