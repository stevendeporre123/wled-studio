'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { cleanState, parsePresets, parseEffect, parseEffects, parsePalettes } = require('../lib/wled');
const { parseResponse } = require('../lib/discover');
const { optionNames } = require('../lib/mqtt');

test('effectbeschrijving: labels, verborgen regelaars en standaardwaarden', () => {
  const fire = parseEffect(66, 'Fire 2012', 'Cooling,Spark rate,,2D Blur,Boost;;!;1;pal=35,sx=64,ix=160,m12=1,c2=128');
  assert.deepEqual(fire.sliders, [
    { key: 'sx', label: 'Cooling' }, { key: 'ix', label: 'Spark rate' }, { key: 'c2', label: '2D Blur' }, { key: 'c3', label: 'Boost' }]);
  assert.deepEqual(fire.colors, [null, null, null]);
  assert.equal(fire.palette, true);
  assert.deepEqual([fire.defaults.pal, fire.defaults.sx, fire.defaults.c1, fire.defaults.m12], [35, 64, 128, 1]);
  const matrix = parseEffect(9, 'Matrix', '!,Spawning rate,Trail,,,Custom color;Spawn,Trail;;2;o1=1');
  assert.deepEqual(matrix.checks, [{ key: 'o1', label: 'Custom color' }]);
  assert.deepEqual(matrix.colors, ['Spawn', 'Trail', null]);
  assert.equal(matrix.palette, false);
  assert.equal(matrix.matrixOnly, true);
  assert.equal(matrix.defaults.o1, true);
  assert.equal(parseEffect(5, 'X', '!;!,!;!;1v').audio, true);
  assert.deepEqual(parseEffect(0, 'Solid').colors, ['Hoofdkleur', null, null]);
});

test('gereserveerde effecten vallen weg en nummers blijven kloppen', () => {
  assert.deepEqual(parseEffects(['Solid', 'RSVD', '-', 'Blink'], ['', '', '', '!']).map((e) => e.id), [0, 3]);
});

test('eigen paletten komen achteraan met hun echte nummer', () => {
  const list = parsePalettes(['Default'], { 0: ['r'], 199: [[0, 1, 1, 1]], 200: [[0, 2, 2, 2]] });
  assert.deepEqual(list.map((p) => [p.id, p.name]), [[0, 'Default'], [200, 'Eigen palet 1'], [199, 'Eigen palet 2']]);
});

test('toestand opschonen laat geen gevaarlijke of ongeldige velden door', () => {
  const out = cleanState({ on: true, bri: 300, rb: true, pdel: 4, psave: 1, seg: [{ id: 0, fx: 5, i: ['FF0000'], col: [[1, 2, 999]] }, { fx: 1 }] });
  assert.deepEqual(out, { on: true, seg: [{ id: 0, fx: 5 }] });
});

test('presets.json: gewone preset, afspeellijst en API-commando', () => {
  const list = parsePresets({
    0: {}, 1: { on: true, bri: 9, n: 'A', seg: [{ id: 0, start: 0, stop: 10, fx: 1 }, { stop: 0 }] },
    2: { n: 'B', seg: [{ id: 0, fx: 2 }] }, 3: { playlist: { ps: [1, 2], dur: 50, transition: [7], repeat: -1 }, n: 'C' }, 4: { win: 'FX=~', n: 'D' }, 5: {},
  });
  assert.deepEqual(list.map((p) => p.type), ['preset', 'preset', 'playlist', 'api']);
  assert.deepEqual([list[0].ib, list[0].sb, list[1].ib, list[1].sb], [true, true, false, false]);
  assert.equal(list[0].state.seg.length, 1);
  assert.deepEqual(list[2].playlist, { ps: [1, 2], dur: [50, 50], transition: [7, 7], repeat: 0, end: 0, r: true });
});

test('mDNS-antwoord lezen, ook als een router het doorstuurt', () => {
  const [d] = parseResponse({
    answers: [{ type: 'PTR', name: '_wled._tcp.local', data: 'toonkast._wled._tcp.local' }],
    additionals: [{ type: 'SRV', name: 'toonkast._wled._tcp.local', data: { target: 'toonkast.local', port: 80 } },
      { type: 'TXT', name: 'toonkast._wled._tcp.local', data: [Buffer.from('mac=AABBCC')] }, { type: 'A', name: 'toonkast.local', data: '10.0.0.7' }],
  }, '10.0.0.1');
  assert.deepEqual(d, { ip: '10.0.0.7', name: 'toonkast', mac: 'aabbcc' });
});

test('dubbele namen krijgen hun nummer in de keuzelijst', () => {
  const names = optionNames([{ id: 1, name: 'A' }, { id: 2, name: 'A' }, { id: 3, name: 'B' }, { id: 4, name: 'Uit' }]);
  assert.deepEqual([...names.values()], ['A (1)', 'A (2)', 'B', 'Uit (4)']);
});
