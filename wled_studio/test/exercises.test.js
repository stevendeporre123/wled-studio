'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Studio } = require('../lib/studio');
const { Exercises, packets } = require('../lib/exercises');
const { DEFAULTS, exerciseFrame, zoneOf, newPacer, movePacer } = require('../public/exercise');
const { MockWled } = require('./mock-wled');

const quiet = { info() {}, warn() {}, error() {} };
const base = { ...DEFAULTS, name: 'Sprint', seconds: 30, mode: 'fill', color: 'time', from: '#00ff00', to: '#ff0000', smooth: false, end: 'blink', endSeconds: 1 };
const timerFrame = (ex, n, t) => exerciseFrame(ex, n, t < ex.seconds ? { phase: 'run', t } : { phase: 'end', t: t - ex.seconds });
const lit = (frame) => {
  let n = 0;
  for (let i = 0; i < frame.length; i += 3) if (frame[i] || frame[i + 1] || frame[i + 2]) n++;
  return n;
};
const until = async (check, ms = 4000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('duurt te lang');
    await new Promise((r) => setTimeout(r, 10));
  }
};

test('beeld: elke seconde een stap, op- en aflopend', () => {
  assert.deepEqual([0, 0.9, 1, 15, 29.9].map((t) => lit(timerFrame(base, 60, t))), [1, 1, 2, 30, 58]);
  assert.deepEqual([0, 1, 15, 29.9].map((t) => lit(timerFrame({ ...base, mode: 'drain' }, 60, t))), [60, 58, 30, 2]);
  // Minder leds dan seconden: elke seconde moet toch een ander beeld geven.
  const frames = Array.from({ length: 29 }, (_, i) => Buffer.from(timerFrame({ ...base, color: 'one' }, 10, i + 1)).toString('hex'));
  assert.ok(frames.slice(3).every((f, i) => f !== frames[i + 2]));
});

test('beeld: kleuren en einde', () => {
  assert.deepEqual([...timerFrame(base, 60, 15).slice(0, 3)], [255, 255, 0]);
  const place = timerFrame({ ...base, color: 'place', mode: 'drain' }, 60, 0);
  assert.deepEqual([[...place.slice(0, 3)], [...place.slice(-3)]], [[0, 255, 0], [255, 0, 0]]);
  assert.deepEqual([30, 30.3].map((t) => lit(timerFrame(base, 60, t))), [60, 0]);
  assert.deepEqual([...timerFrame(base, 1, 30)], [255, 0, 0]);
});

test('lange strips gaan in meerdere pakketten', () => {
  const list = packets(new Uint8Array(600 * 3).fill(7));
  assert.deepEqual(list.map((p) => [p[0], p.readUInt16BE(2), (p.length - 4) / 3]), [[4, 0, 489], [4, 489, 111]]);
});

async function setup(t, count = 1) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wled-'));
  const studio = new Studio({ dataDir: dir, log: quiet, retryMs: 100 });
  const timers = new Exercises(studio, quiet);
  const mocks = [];
  for (let i = 0; i < count; i++) {
    const mock = await new MockWled({ mac: `aabbccddee0${i}`, name: `Strip ${i}` }).listen();
    mocks.push(mock);
    await studio.addDevice(mock.host);
  }
  t.after(() => {
    timers.stopAll();
    studio.stop();
    mocks.forEach((m) => m.close());
  });
  await until(() => studio.devices().every((d) => d.loaded));
  return { studio, timers, mocks, ids: studio.devices().map((d) => d.id) };
}
const strip = (device, extra = {}) => ({ device, start: 0, stop: null, rev: false, ...extra });

test('timer loopt op twee toestellen, eindigt en laat de stand ongemoeid', async (t) => {
  const { timers, mocks, ids } = await setup(t, 2);
  const before = structuredClone(mocks[0].state);
  const { id } = timers.save({ ...base, seconds: 2, strips: ids.map((d) => strip(d)) });
  const seen = [];
  timers.on('state', () => seen.push([timers.state()[id].phase, timers.state()[id].remaining].join()));
  timers.start(id);
  await until(() => mocks.every((m) => m.realtime && lit(m.realtime) === 30));
  await until(() => mocks.every((m) => m.realtime && lit(m.realtime) === 60));
  await until(() => mocks.every((m) => !m.realtime));
  assert.deepEqual(seen, ['run,2', 'run,1', 'end,0', 'idle,0']);
  assert.deepEqual(mocks[0].state, before);
});

test('links en rechts op één toestel, met een omgekeerde kant', async (t) => {
  const { timers, mocks: [mock], ids: [d] } = await setup(t);
  const { id } = timers.save({ ...base, mode: 'drain', color: 'place', strips: [strip(d, { stop: 30 }), strip(d, { start: 30, rev: true })] });
  timers.start(id);
  await until(() => mock.realtime && lit(mock.realtime) === 60);
  const at = (i) => [...mock.realtime.subarray(i * 3, i * 3 + 3)];
  assert.deepEqual([at(0), at(29), at(30), at(59)], [[0, 255, 0], [255, 0, 0], [255, 0, 0], [0, 255, 0]]);
  await until(() => lit(mock.realtime) === 58);
  assert.deepEqual([at(29), at(30)], [[0, 0, 0], [0, 0, 0]]);
  timers.stop(id);
  await until(() => !mock.realtime);
});

test('tweede timer neemt de strip over; dubbele naam en toestel in gebruik worden geweigerd', async (t) => {
  const { studio, timers, mocks: [mock], ids: [d] } = await setup(t);
  const a = timers.save({ ...base, strips: [strip(d)] }).id;
  assert.throws(() => timers.save({ ...base, name: 'sprint', strips: [strip(d)] }), /bestaat al/);
  const b = timers.save({ ...base, name: 'Minuut', seconds: 60, mode: 'drain', strips: [strip(d)] }).id;
  assert.throws(() => studio.removeDevice(d), /oefening "Sprint"/);
  timers.save({ ...base, name: 'Lange minuut', seconds: 60, mode: 'drain', strips: [strip(d)] }, b);
  assert.equal(timers.list()[1].slug, 'minuut'); // hernoemen laat de entiteit-ID's ongemoeid
  timers.start(a);
  timers.start(b);
  assert.deepEqual([timers.state()[a].phase, timers.state()[b].phase], ['idle', 'run']);
  await until(() => mock.realtime && lit(mock.realtime) === 60);
  timers.setSeconds(b, 45);
  assert.equal(timers.list()[1].seconds, 45);
  assert.throws(() => timers.setSeconds(b, 0), /1 en 3600/);
});

test('meldt het als WLED geen realtime-data aanneemt', async (t) => {
  const { timers, mocks: [mock], ids: [d] } = await setup(t);
  mock.ignoreRealtime = true;
  const { id } = timers.save({ ...base, strips: [strip(d)] });
  timers.start(id);
  await until(() => timers.state()[id].error);
  assert.match(timers.state()[id].error, /Receive UDP realtime/);
});

test('beeld: teller, hartslagzones en reactie', () => {
  const counter = { ...base, kind: 'counter', goal: 20, color: 'one' };
  assert.deepEqual([0, 1, 10].map((count) => lit(exerciseFrame(counter, 60, { phase: 'run', t: 0, count }))), [1, 3, 30]);
  assert.deepEqual([0, 94, 95, 114, 133, 152, 171, 200].map((b) => zoneOf(b, 190)), [0, 0, 1, 2, 3, 4, 5, 5]);
  const heart = { ...base, kind: 'heart', maxHr: 200, pulse: false };
  const bar = exerciseFrame(heart, 50, { phase: 'run', t: 0, bpm: 150, beat: 0 });
  assert.equal(lit(bar), 30);
  assert.deepEqual([...bar.slice(29 * 3, 30 * 3)], [0, 255, 0]);
  const react = { ...base, kind: 'react', seconds: 1 };
  assert.deepEqual(['flash', 'burst'].map((effect) => lit(exerciseFrame({ ...react, effect }, 60, { phase: 'run', t: 0.25 }))), [60, 30]);
});

test('teller start bij de eerste tel en viert het doel', async (t) => {
  const { timers, mocks: [mock], ids: [d] } = await setup(t);
  const { id } = timers.save({ ...base, kind: 'counter', goal: 3, end: 'party', strips: [strip(d)] });
  timers.command(id, 'count');
  assert.deepEqual([timers.state()[id].phase, timers.state()[id].count], ['run', 1]);
  await until(() => mock.realtime && lit(mock.realtime) === 20);
  timers.command(id, 'count');
  timers.command(id, 'count', 'PRESS');
  timers.command(id, 'count'); // te veel tellen verandert niets
  assert.deepEqual([timers.state()[id].phase, timers.state()[id].count], ['end', 3]);
  await until(() => !mock.realtime);
  assert.equal(timers.state()[id].phase, 'idle');
  assert.throws(() => timers.command(id, 'bpm', 100), /Onbekende opdracht/);
});

test('aan/uit: enkel de juiste knop telt, met reactietijd', async (t) => {
  const { timers, mocks: [mock], ids: [d] } = await setup(t);
  const { id } = timers.save({ ...base, kind: 'tap', goal: 2, pause: 0, end: 'none', strips: [strip(d, { stop: 20 }), strip(d, { start: 20 })] });
  timers.start(id);
  const first = timers.state()[id].target;
  await until(() => mock.realtime && lit(mock.realtime) === (first ? 40 : 20));
  timers.command(id, 'hit', String(2 - first)); // de andere strip
  assert.equal(timers.state()[id].count, 0);
  timers.command(id, 'hit', String(first + 1));
  assert.equal(timers.state()[id].count, 1);
  timers.command(id, 'hit', 'PRESS'); // nog geen strip aan
  assert.equal(timers.state()[id].count, 1);
  await until(() => timers.state()[id].target === 1 - first);
  timers.command(id, 'hit', 'PRESS');
  await until(() => timers.state()[id].phase === 'idle' && !mock.realtime);
  assert.ok(timers.state()[id].average > 0 && timers.state()[id].average < 1);
});

test('reactie komt bovenop een lopende oefening; oefeningen op andere leds lopen naast elkaar', async (t) => {
  const { timers, mocks: [mock], ids: [d] } = await setup(t);
  const left = timers.save({ ...base, mode: 'drain', color: 'one', strips: [strip(d, { stop: 30 })] }).id;
  const heart = timers.save({ ...base, name: 'Hart', kind: 'heart', heart: 'whole', maxHr: 200, pulse: false, strips: [strip(d, { start: 30 })] }).id;
  const flash = timers.save({ ...base, name: 'Stap', kind: 'react', from: '#0000ff', seconds: 1, strips: [strip(d, { stop: 10 })] }).id;
  timers.command(heart, 'bpm', '185');
  timers.start(left);
  timers.start(heart);
  const at = (i) => [...mock.realtime.subarray(i * 3, i * 3 + 3)];
  await until(() => mock.realtime && at(20)[1] === 255 && at(40)[0] === 255);
  timers.command(flash, 'trigger', 'PRESS');
  await until(() => at(5)[2] > 100);
  assert.deepEqual([at(20), at(40)], [[0, 255, 0], [255, 0, 0]]);
  await until(() => timers.state()[flash].phase === 'idle');
  assert.deepEqual([left, heart].map((x) => timers.state()[x].phase), ['run', 'run']);
  assert.throws(() => timers.command(heart, 'bpm', 'unknown'), /hartslag/);
});

test('pacer: juiste snelheid, keren en sneller per niveau', () => {
  const ex = { ...base, kind: 'pacer', meters: 10, speed: 9, stepSpeed: 0.9, stepSeconds: 10, lanes: 0 }; // 2,5 m/s: 4 s per baan
  const p = newPacer(ex);
  movePacer(ex, p, 3 + 2);
  assert.deepEqual([p.lane, p.pos], [0, 0.5]);
  const brightest = () => {
    const f = exerciseFrame(ex, 100, { phase: 'run', t: 0, pacer: p });
    const on = Array.from({ length: 100 }, (_, i) => f[i * 3 + 1]).map((v, i) => (v === 255 ? i : -1)).filter((i) => i >= 0);
    return [Math.min(...on), Math.max(...on)];
  };
  assert.deepEqual(brightest(), [45, 49]);
  for (let i = 0; i < 80; i++) movePacer(ex, p, 0.05); // kleine stapjes geven hetzelfde resultaat
  assert.equal(p.lane, 1);
  assert.ok(Math.abs(p.pos - 0.5) < 1e-6);
  assert.deepEqual(brightest(), [50, 54]); // op de terugweg zit de staart aan de andere kant
  movePacer(ex, p, 6.1); // ruim 12 s gelopen: na baan 3 begint niveau 2
  assert.deepEqual([p.lane, p.level, p.speed], [3, 2, 9.9]);
  const fixed = { ...ex, stepSpeed: 0, lanes: 2 };
  assert.equal(movePacer(fixed, newPacer(fixed), 1000).lane, 2);
});

test('pacer: resultaat blijft staan na stoppen', async (t) => {
  const { timers, mocks: [mock], ids: [d] } = await setup(t);
  const { id } = timers.save({ ...base, kind: 'pacer', meters: 1, speed: 25, lanes: 0, strips: [strip(d)] });
  timers.command(id, 'speed', '12.5');
  assert.equal(timers.list()[0].speed, 12.5);
  assert.throws(() => timers.command(id, 'speed', '40'), /tussen 1 en 25/);
  timers.start(id);
  await until(() => mock.realtime && timers.state()[id].count >= 2, 6000);
  timers.stop(id);
  await until(() => !mock.realtime);
  const s = timers.state()[id];
  assert.deepEqual([s.phase, s.level, s.distance], ['idle', 1, s.count]);
});
