'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Studio } = require('../lib/studio');
const { MockWled } = require('./mock-wled');

const quiet = { info() {}, warn() {}, error() {} };
const until = async (check, ms = 3000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('duurt te lang');
    await new Promise((r) => setTimeout(r, 10));
  }
};

async function setup(t, options) {
  const mock = await new MockWled(options).listen();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wled-'));
  const studio = new Studio({ dataDir: dir, log: quiet, retryMs: 100 });
  t.after(() => {
    studio.stop();
    mock.close();
  });
  const { id } = await studio.addDevice(mock.host);
  await until(() => studio.devices()[0].loaded);
  return { mock, dir, studio, id };
}
const look = (state, fx) => ({ ...structuredClone(state), seg: [{ ...structuredClone(state.seg[0]), fx }] });
const input = (name, state, extra = {}) => ({ name, state, ib: true, sb: true, show: true, ...extra });

test('preset bewaren, tonen, aanpassen en verwijderen', async (t) => {
  const { mock, studio, id } = await setup(t);
  const { id: pid } = await studio.savePreset(id, input('Welkom', look(mock.state, 4)));
  assert.equal(pid, 1);
  assert.equal(mock.presets[1].n, 'Welkom');
  await until(() => studio.state()[id].active === 1);
  await studio.savePreset(id, input('Welkom 2', look(mock.state, 2)), 1);
  assert.equal(mock.presets[1].seg[0].fx, 2);
  assert.equal(studio.devices()[0].presets.length, 1);
  await assert.rejects(studio.savePreset(id, input('welkom 2', look(mock.state, 1))), /bestaat al/);
  await assert.rejects(studio.savePreset(id, input('uit', look(mock.state, 1))), /gereserveerd/);
  await studio.deletePreset(id, 1);
  assert.deepEqual(studio.devices()[0].presets, []);
});

test('bewaren zonder live tonen zet de vorige stand terug', async (t) => {
  const { mock, studio, id } = await setup(t);
  await studio.savePreset(id, input('Een', look(mock.state, 4)));
  await until(() => mock.state.ps === 1);
  const state = look(mock.state, 6);
  state.seg.push({ ...state.seg[0], id: 1, start: 30, stop: 60 });
  state.seg[0].stop = 30;
  await studio.savePreset(id, input('Twee', state, { show: false }));
  assert.equal(mock.presets[2].seg.filter((s) => s.stop).length, 2);
  assert.equal(mock.state.seg.length, 1);
  assert.deepEqual([mock.state.seg[0].fx, mock.state.seg[0].stop, mock.state.ps], [4, 60, 1]);
});

test('annuleren herstelt segmenten, kleuren en de actieve afspeellijst', async (t) => {
  const { mock, studio, id } = await setup(t);
  const before = structuredClone(await studio.snapshot(id));
  await studio.live(id, { seg: [{ id: 0, stop: 20, n: 'Links' }, { id: 1, start: 20, stop: 60, fx: 1 }] });
  await until(() => mock.state.seg.length === 2);
  await studio.restore(id, before);
  assert.deepEqual(mock.state.seg, before.seg);
  await studio.savePreset(id, input('A', look(mock.state, 1)));
  await studio.savePreset(id, input('B', look(mock.state, 2)));
  await studio.savePlaylist(id, { name: 'Lus', show: true, playlist: { ps: [1, 2], dur: [100, 100], transition: [7, 7], repeat: 0, end: 0, r: false } });
  await until(() => studio.state()[id].active === 3);
  const running = structuredClone(await studio.snapshot(id));
  await studio.live(id, { seg: [{ id: 0, fx: 5 }] });
  await until(() => mock.state.pl === -1);
  await studio.restore(id, running);
  await until(() => mock.state.pl === 3);
  await assert.rejects(studio.deletePreset(id, 2), /afspeellijst "Lus"/);
  await until(() => studio.state()[id].active === 3 && mock.state.ps === 1);
  await studio.activate(id, 1); // is al de huidige stap, maar moet de lijst wel stoppen
  await until(() => studio.state()[id].active === 1 && mock.state.pl === -1);
});

test('bezet toestel wordt opnieuw geprobeerd; mislukt bewaren geeft een fout', async (t) => {
  const { mock, studio, id } = await setup(t);
  mock.busy = 2;
  const lib = await studio.library(id);
  assert.equal(lib.palettes.at(-1).id, 200);
  mock.cut = 2;
  assert.equal((await studio.snapshot(id)).bri, 128);
  mock.save = () => {};
  await assert.rejects(studio.savePreset(id, input('Vol', look(mock.state, 1))), /niet bewaard/);
});

test('uit laat een preset zonder helderheid de strip weer aanzetten', async (t) => {
  const { mock, studio, id } = await setup(t);
  await studio.savePreset(id, input('Kleur', look(mock.state, 4), { ib: false, sb: false }));
  await studio.allOff();
  await until(() => !mock.state.on);
  await studio.activate(id, 1);
  await until(() => mock.state.on && mock.state.ps === 1);
});

test('een preset op naam bewaren vervangt de vorige en laat de strip met rust', async (t) => {
  const { mock, studio, id } = await setup(t);
  const state = (r) => ({ on: true, bri: 200, seg: [{ id: 0, on: true, fx: 0, col: [[r, 0, 0]] }] });
  const before = structuredClone(mock.state.seg[0].col);
  assert.deepEqual(await studio.putPreset(id, { name: 'Club', state: state(10) }), { id: 1 });
  assert.deepEqual(await studio.putPreset(id, { name: 'club', state: state(20) }), { id: 1 });
  const { presets } = studio.devices()[0];
  assert.equal(presets.length, 1);
  assert.equal(presets[0].state.seg[0].col[0][0], 20);
  assert.deepEqual(mock.state.seg[0].col, before);
  await assert.rejects(studio.putPreset(id, { state: state(1) }), /naam/);
});

test('presets blijven gekend als het toestel wegvalt, ook na een herstart', async (t) => {
  const { mock, dir, studio, id } = await setup(t);
  await studio.savePreset(id, input('Welkom', look(mock.state, 4)));
  mock.close();
  await until(() => !studio.state()[id].online);
  await assert.rejects(async () => studio.activate(id, 1), /niet bereikbaar/);
  studio.stop();
  const again = new Studio({ dataDir: dir, log: quiet, retryMs: 100 });
  again.start();
  t.after(() => again.stop());
  assert.equal(again.devices()[0].presets[0].name, 'Welkom');
});

test('zelfde toestel op een nieuw adres houdt zijn plaats', async (t) => {
  const { studio, id } = await setup(t);
  const moved = await new MockWled().listen();
  t.after(() => moved.close());
  await studio.addDevice(moved.host);
  assert.deepEqual(studio.devices().map((d) => [d.id, d.host]), [[id, moved.host]]);
  await assert.rejects(studio.addDevice(moved.host), /al in de lijst/);
});

test('live beeld loopt enkel zolang iemand kijkt', async (t) => {
  const { mock, studio, id } = await setup(t);
  const conn = studio.connections.get(id);
  let frames = 0;
  conn.on('frame', () => frames++);
  conn.watch(1);
  await until(() => frames > 2);
  conn.watch(-1);
  await until(() => !mock.viewer);
});
