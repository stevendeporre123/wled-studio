'use strict';
/**
 * Nagebootst WLED-toestel voor tests en ontwikkeling: JSON API, WebSocket, live beeld en presets.json.
 * Los starten: npm run mock -- <poort> <naam> <leds | breedtexhoogte>
 */
const dgram = require('node:dgram');
const http = require('node:http');
const { WebSocketServer } = require('ws');

const DATA = {
  effects: ['Solid', 'Blink', 'Breathe', 'RSVD', 'Rainbow', 'Fire 2012', 'Colorwaves', 'Matrix', 'Gravimeter'],
  fxdata: ['', '!,Duty cycle;!,!;!;01', '!;!,!;!;01', '', '!,Size;;!', 'Cooling,Spark rate,,2D Blur,Boost;;!;1;pal=35,sx=64,ix=160,m12=1,c2=128',
    '!,Hue;!;!;;pal=26', '!,Spawning rate,Trail,,,Custom color;Spawn,Trail;;2', '!,Rate of fall;!,!;!;1v;ix=128,m12=2,si=0'],
  palettes: ['Default', '* Random Cycle', '* Color 1', '* Colors 1&2', 'Party', 'Ocean'],
  palx: {
    0: [[0, 85, 0, 171], [128, 171, 85, 0], [255, 43, 0, 213]], 1: ['r', 'r', 'r', 'r'], 2: ['c1'], 3: ['c1', 'c1', 'c2', 'c2'],
    4: [[0, 85, 0, 171], [128, 184, 71, 0], [255, 43, 0, 213]], 5: [[0, 0, 0, 80], [128, 0, 120, 160], [255, 120, 220, 255]], 200: [[0, 255, 0, 0], [255, 0, 0, 255]],
  },
};

const newSegment = (id, start, stop) => ({
  id, start, stop, len: stop - start, grp: 1, spc: 0, of: 0, on: true, frz: false, bri: 255, cct: 127, set: 0, lc: 1,
  col: [[255, 160, 0], [0, 0, 0], [0, 0, 0]], fx: 0, sx: 128, ix: 128, pal: 0, c1: 128, c2: 128, c3: 16,
  sel: true, rev: false, mi: false, o1: false, o2: false, o3: false, si: 0, m12: 0, bm: 0,
});

class MockWled {
  constructor({ name = 'Mock', mac = 'aabbccddeeff', leds = 60, matrix = null, data = DATA, presets = {}, saveMs = 150 } = {}) {
    Object.assign(this, { matrix, data, presets, saveMs });
    this.cut = 0; // aantal volgende antwoorden dat halverwege afbreekt
    this.busy = 0; // aantal volgende verzoeken dat 503 krijgt
    this.log = [];
    this.info = {
      ver: '16.0.0', name, mac, arch: 'esp32', brand: 'WLED', live: false, lm: '', fxcount: data.effects.length, palcount: data.palettes.length, cpalcount: 1,
      leds: { count: leds, maxseg: 32, rgbw: false, lc: 1, ...(matrix ? { matrix } : {}) }, fs: { pmt: 1 },
    };
    const seg = newSegment(0, 0, matrix ? matrix.w : leds);
    if (matrix) Object.assign(seg, { startY: 0, stopY: matrix.h });
    this.state = { on: true, bri: 128, transition: 7, bs: 0, ps: -1, pl: -1, ledmap: 0, mainseg: 0, seg: [seg] };
  }

  apply(msg, presetId = 0) {
    const s = this.state;
    this.log.push(msg);
    let changed = false;
    for (const k of ['on', 'bri', 'transition', 'bs', 'mainseg']) {
      if (msg[k] !== undefined && msg[k] !== s[k]) {
        changed ||= k === 'on' || k === 'bri';
        s[k] = msg[k];
      }
    }
    (msg.seg ?? []).forEach((patch, i) => {
      const id = patch.id ?? i;
      let seg = s.seg.find((x) => x.id === id);
      if (!seg) {
        if (!(patch.stop > 0)) return;
        s.seg.push((seg = newSegment(id, 0, patch.stop)));
      }
      const { n, i: leds, ...rest } = patch;
      const old = { ...seg };
      Object.assign(seg, rest);
      if (n) seg.n = n;
      else if (n === '') delete seg.n;
      seg.len = seg.stop - seg.start;
      if (patch.fx !== undefined && !presetId) this.stopPlaylist();
      changed ||= Object.keys(rest).some((k) => JSON.stringify(rest[k]) !== JSON.stringify(old[k]));
    });
    s.seg = s.seg.filter((x) => x.stop > x.start);
    if (changed) s.ps = -1;
    if (msg.psave) this.save(msg.psave, msg);
    if (msg.pdel) {
      delete this.presets[msg.pdel];
      this.info.fs.pmt++;
    }
    if (changed && msg.pd) s.ps = msg.pd;
    else if (msg.ps > 0 && msg.ps !== s.ps) {
      this.stopPlaylist();
      this.load(msg.ps);
    }
    if (msg.playlist) this.startPlaylist(msg.playlist, presetId);
    this.broadcast();
  }

  save(slot, { n, ql, ib, sb, playlist }) {
    setTimeout(() => {
      const { on, bri, transition, bs, mainseg, seg } = structuredClone(this.state);
      const bounds = ({ len, start, stop, startY, stopY, ...rest }) => ({ ...rest, n: rest.n ?? '', ...(sb ? { start, stop, startY, stopY } : {}) });
      const body = playlist ? { playlist, on: true } : {
        ...(ib ? { on, bri, transition, bs } : {}), mainseg,
        seg: [...seg.map(bounds), ...(sb ? Array.from({ length: 32 - seg.length }, () => ({ stop: 0 })) : [])],
      };
      this.presets[slot] = JSON.parse(JSON.stringify({ ...body, n, ...(ql ? { ql } : {}) }));
      this.info.fs.pmt++;
      this.broadcast();
    }, this.saveMs);
  }

  load(id) {
    setTimeout(() => {
      const preset = this.presets[id];
      if (!preset) return;
      const { ps, ...rest } = structuredClone(preset);
      this.apply(rest, id);
      if (!preset.playlist) this.state.ps = id;
      this.broadcast();
    }, 20);
  }

  startPlaylist(list, id) {
    this.stopPlaylist();
    this.state.pl = id;
    let i = -1;
    const next = () => {
      i = (i + 1) % list.ps.length;
      this.load(list.ps[i]);
      if (list.dur[i]) this.playlistTimer = setTimeout(next, list.dur[i] * 100);
    };
    next();
  }

  stopPlaylist() {
    clearTimeout(this.playlistTimer);
    this.state.pl = -1;
  }

  broadcast() {
    const text = JSON.stringify({ state: this.state, info: this.info });
    for (const ws of this.wss?.clients ?? []) ws.send(text);
  }

  /** Eenvoudige animatie met de ingestelde kleuren of het palet, enkel om iets te zien. */
  frame() {
    const { w, h } = this.matrix ?? { w: this.info.leds.count, h: 1 };
    const head = this.matrix ? [0x4c, 2, w, h] : [0x4c, 1];
    const buf = Buffer.alloc(head.length + w * h * 3);
    buf.set(head);
    if (this.realtime) {
      buf.set(this.realtime, head.length);
      return buf;
    }
    if (!this.state.on) return buf;
    const t = Date.now() / 1000;
    for (const s of this.state.seg) {
      if (!s.on) continue;
      const pal = (this.data.palx[s.pal] ?? []).filter((c) => Array.isArray(c));
      const dim = (s.bri / 255) * Math.sqrt(this.state.bri / 255);
      for (let y = s.startY ?? 0; y < (s.stopY ?? 1); y++) {
        for (let x = s.start; x < s.stop; x++) {
          let color = s.col[0];
          if (s.fx) {
            const len = s.stop - s.start;
            const p = (((x - s.start) / len + Math.sin(y / 3 + t) * 0.12 + (t * s.sx) / 1000) % 1 + 1) % 1;
            if (pal.length > 1) {
              const at = p * 255;
              const j = Math.max(1, pal.findIndex((c) => c[0] >= at));
              const [a, b] = [pal[j - 1], pal[j]];
              const f = (at - a[0]) / Math.max(1, b[0] - a[0]);
              color = [1, 2, 3].map((n) => a[n] + (b[n] - a[n]) * f);
            } else color = s.col[0].map((c, n) => c * p + s.col[1][n] * (1 - p));
          }
          const o = head.length + (y * w + x) * 3;
          for (let n = 0; n < 3; n++) buf[o + n] = Math.max(0, Math.min(255, color[n] * dim));
        }
      }
    }
    return buf;
  }

  async listen(port = 0) {
    const names = this.data;
    this.server = http.createServer(async (req, res) => {
      const reply = (body, code = 200) => {
        res.writeHead(code, { 'content-type': 'application/json' });
        const text = JSON.stringify(body);
        res.end(this.cut > 0 && this.cut-- ? text.slice(0, text.length / 2) : text);
      };
      let body = '';
      for await (const chunk of req) body += chunk;
      if (this.busy > 0) {
        this.busy--;
        return reply({ error: 3 }, 503);
      }
      const url = new URL(req.url, 'http://mock');
      if (req.method === 'POST' && url.pathname === '/json/state') {
        this.apply(JSON.parse(body));
        return reply({ success: true });
      }
      const page = Number(url.searchParams.get('page') ?? 0);
      const ids = Object.keys(names.palx);
      const routes = {
        '/json/state': () => this.state, '/json/info': () => this.info, '/json/eff': () => names.effects, '/json/fxdata': () => names.fxdata,
        '/json/pal': () => names.palettes, '/presets.json': () => ({ 0: {}, ...this.presets }),
        '/json/palx': () => ({ m: Math.floor(ids.length / 8), p: Object.fromEntries(ids.slice(page * 8, page * 8 + 8).map((i) => [i, names.palx[i]])) }),
      };
      const route = routes[url.pathname];
      return route ? reply(route()) : reply({ error: 'not found' }, 404);
    });
    this.udp = dgram.createSocket('udp4');
    this.udp.on('message', (msg) => this.receive(msg));
    await new Promise((r) => this.udp.bind(0, '127.0.0.1', r));
    this.info.udpport = this.udp.address().port;
    this.wss = new WebSocketServer({ server: this.server, path: '/ws' });
    this.wss.on('connection', (ws) => {
      ws.send(JSON.stringify({ state: this.state, info: this.info }));
      ws.on('message', (raw) => {
        const text = raw.toString();
        if (text[0] === 'p') return ws.send('pong');
        const msg = JSON.parse(text);
        if ('lv' in msg) this.viewer = msg.lv ? ws : null;
        else this.apply(msg);
      });
      ws.on('close', () => this.viewer === ws && (this.viewer = null));
    });
    this.live = setInterval(() => this.viewer?.send(this.frame()), 40);
    await new Promise((r) => this.server.listen(port, '127.0.0.1', r));
    this.host = `127.0.0.1:${this.server.address().port}`;
    return this;
  }

  /** Realtime via UDP, enkel het DNRGB-formaat. */
  receive(msg) {
    if (msg[0] !== 4 || this.ignoreRealtime) return;
    clearTimeout(this.realtimeTimer);
    const stop = () => {
      this.realtime = null;
      this.info.live = false;
    };
    if (msg[1] === 0) return stop();
    this.realtime ??= Buffer.alloc(this.info.leds.count * 3);
    msg.copy(this.realtime, msg.readUInt16BE(2) * 3, 4);
    this.info.live = true;
    this.realtimeTimer = setTimeout(stop, msg[1] * 1000);
  }

  close() {
    clearTimeout(this.realtimeTimer);
    if (this.udp) this.udp.close();
    this.udp = null;
    clearInterval(this.live);
    this.stopPlaylist();
    for (const ws of this.wss.clients) ws.terminate();
    this.server.closeAllConnections();
    this.server.close();
  }
}

module.exports = { MockWled, DATA };

if (require.main === module) {
  const [port = 8181, name = 'Mock', size = '60'] = process.argv.slice(2);
  const [w, h] = size.split('x').map(Number);
  const data = process.env.MOCK_DATA ? JSON.parse(require('node:fs').readFileSync(process.env.MOCK_DATA, 'utf8')) : DATA;
  const mac = Number(port).toString(16).padStart(12, 'a');
  new MockWled({ name, mac, leds: h ? w * h : w, matrix: h ? { w, h } : null, data }).listen(Number(port))
    .then((m) => console.log(`${name} op ${m.host}`));
}
