'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Studio } = require('../lib/studio');
const { Timers, packets } = require('../lib/timers');
const { timerFrame } = require('../public/timer');
const { MockWled } = require('./mock-wled');

const quiet = { info() {}, warn() {}, error() {} };
const base = { name: 'Sprint', seconds: 30, mode: 'fill', color: 'time', from: '#00ff00', to: '#ff0000', smooth: false, end: 'blink', endSeconds: 1 };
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
  const timers = new Timers(studio, quiet);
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
  assert.throws(() => studio.removeDevice(d), /timer "Sprint"/);
  timers.save({ ...base, name: 'Lange minuut', seconds: 60, mode: 'drain', strips: [strip(d)] }, b);
  assert.equal(timers.list()[1].slug, 'minuut'); // hernoemen laat de entiteit-ID's ongemoeid
  timers.start(a);
  timers.start(b);
  assert.deepEqual([timers.state()[a].phase, timers.state()[b].phase], ['idle', 'run']);
  await until(() => mock.realtime && lit(mock.realtime) === 60);
  timers.setSeconds(b, 45);
  assert.equal(timers.list()[1].seconds, 45);
  assert.throws(() => timers.setSeconds(b, 0), /1 tot 3600/);
});

test('meldt het als WLED geen realtime-data aanneemt', async (t) => {
  const { timers, mocks: [mock], ids: [d] } = await setup(t);
  mock.ignoreRealtime = true;
  const { id } = timers.save({ ...base, strips: [strip(d)] });
  timers.start(id);
  await until(() => timers.state()[id].error);
  assert.match(timers.state()[id].error, /Receive UDP realtime/);
});
