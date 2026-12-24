'use strict';
const fs = require('node:fs');
const path = require('node:path');
const fastify = require('fastify');
const { WebSocketServer } = require('ws');
const { Studio } = require('./lib/studio');
const { Exercises } = require('./lib/exercises');
const { HaMqtt } = require('./lib/mqtt');
const { discover } = require('./lib/discover');
const { KINDS } = require('./public/exercise');
const { version } = require('./package.json');

const log = {
  info: (m) => console.log(`${new Date().toISOString()} INFO  ${m}`),
  warn: (m) => console.warn(`${new Date().toISOString()} WARN  ${m}`),
  error: (m) => console.error(`${new Date().toISOString()} ERROR ${m}`),
};

const TOKEN = process.env.SUPERVISOR_TOKEN;
const DATA_DIR = process.env.DATA_DIR || '/data';
const INGRESS_IP = '172.30.32.2';

async function supervisor(endpoint) {
  const res = await fetch(`http://supervisor${endpoint}`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  const body = await res.json();
  if (!res.ok || body.result !== 'ok') throw new Error(body.message || `HTTP ${res.status}`);
  return body.data;
}

async function findPort() {
  if (!TOKEN) return Number(process.env.PORT) || 8099;
  const info = await supervisor('/addons/self/info');
  return info.ingress_port;
}

async function findMqtt() {
  const file = path.join(DATA_DIR, 'options.json');
  const o = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  const host = o.mqtt_host || process.env.MQTT_HOST;
  if (host) {
    return { url: `mqtt://${host}:${o.mqtt_port || process.env.MQTT_PORT || 1883}`, username: o.mqtt_username, password: o.mqtt_password };
  }
  if (!TOKEN) return null;
  const s = await supervisor('/services/mqtt');
  return { url: `${s.ssl ? 'mqtts' : 'mqtt'}://${s.host}:${s.port}`, username: s.username, password: s.password };
}

// ---- invoervalidatie ----
const obj = (properties, required = Object.keys(properties)) => ({ type: 'object', additionalProperties: false, properties, required });
const int = (minimum, maximum) => ({ type: 'integer', minimum, maximum });
const num = (minimum, maximum) => ({ type: 'number', minimum, maximum });
const name = { type: 'string', minLength: 1, maxLength: 60, pattern: '\\S' };
const color = { type: 'string', pattern: '^#[0-9a-f]{6}$' };
const entries = (items) => ({ type: 'array', minItems: 1, maxItems: 100, items });
const wledState = { type: 'object', required: ['seg'], properties: { seg: { type: 'array', minItems: 1, maxItems: 64, items: { type: 'object' } } } };
const schemas = {
  device: obj({ host: { type: 'string', maxLength: 253, pattern: '^[A-Za-z0-9.-]+(:[0-9]{1,5})?$' } }),
  light: { ...obj({ on: { type: 'boolean' }, bri: int(1, 255) }, []), minProperties: 1 },
  preset: obj({ name, state: wledState, ib: { type: 'boolean' }, sb: { type: 'boolean' }, show: { type: 'boolean' } }),
  playlist: obj({
    name, show: { type: 'boolean' },
    playlist: obj({
      ps: entries(int(1, 250)), dur: entries(int(0, 65530)), transition: entries(int(0, 655)), repeat: int(0, 127), end: int(0, 255), r: { type: 'boolean' },
    }),
  }),
  snapshot: wledState,
  exercise: obj({
    name, kind: { enum: Object.keys(KINDS) }, seconds: int(1, 3600), goal: int(1, 1000), mode: { enum: ['fill', 'drain'] },
    color: { enum: ['one', 'time', 'place'] }, from: color, to: color, smooth: { type: 'boolean' },
    end: { enum: ['blink', 'full', 'party', 'none'] }, endSeconds: int(1, 60),
    effect: { enum: ['flash', 'wave', 'burst'] }, maxHr: int(100, 230), heart: { enum: ['bar', 'whole'] }, pulse: { type: 'boolean' }, pause: int(0, 30),
    meters: num(1, 200), speed: num(1, 25), stepSpeed: num(0, 5), stepSeconds: int(5, 600), lanes: int(0, 1000),
    strips: {
      type: 'array', minItems: 1, maxItems: 16,
      items: obj({ device: { type: 'string' }, start: int(0, 65535), stop: { type: ['integer', 'null'], minimum: 1, maximum: 65535 }, rev: { type: 'boolean' } }),
    },
  }),
  command: obj({ value: { type: 'integer' } }, []),
};

async function main() {
  const studio = new Studio({ dataDir: DATA_DIR, log });
  const exercises = new Exercises(studio, log);
  let ha = null;
  let mqttHint = null;

  const status = () => ({
    version,
    mqtt: { connected: ha?.connected ?? false, error: ha ? ha.error : mqttHint },
  });

  const app = fastify({ ajv: { customOptions: { coerceTypes: false } } });
  // Met host_network staat de poort open op het LAN; alleen Home Assistant (ingress) mag binnen.
  const allowed = (req) => !TOKEN || req.socket.remoteAddress?.replace('::ffff:', '') === INGRESS_IP;
  app.addHook('onRequest', async (req, reply) => {
    if (!allowed(req.raw)) return reply.code(403).send({ message: 'Alleen toegankelijk via Home Assistant' });
  });
  app.setErrorHandler((err, req, reply) => {
    const code = err.statusCode ?? 500;
    if (code >= 500) log.error(err.stack);
    reply.code(code).send({ message: err.validation ? `Ongeldige invoer: ${err.message}` : err.message });
  });

  app.register(require('@fastify/static'), {
    root: path.join(__dirname, 'public'), index: false, cacheControl: false,
    setHeaders: (reply) => reply.header('cache-control', 'no-store'),
  });
  // Versie in elke bestandslink: een browser of proxy (bv. Cloudflare) kan na een update geen oude bestanden meer tonen.
  const index = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8').replaceAll('__VERSION__', version);
  app.get('/', (req, reply) => reply.type('text/html; charset=utf-8').header('cache-control', 'no-store').send(index));
  const vendor = {
    'dataTables.js': 'datatables.net/js/dataTables.min.js',
    'dataTables.dt.js': 'datatables.net-dt/js/dataTables.dataTables.min.js',
    'dataTables.css': 'datatables.net-dt/css/dataTables.dataTables.min.css',
  };
  for (const [url, file] of Object.entries(vendor)) {
    const body = fs.readFileSync(path.join(__dirname, 'node_modules', file));
    app.get(`/vendor/${url}`, (req, reply) =>
      reply.type(url.endsWith('.css') ? 'text/css' : 'text/javascript').header('cache-control', 'max-age=86400').send(body));
  }

  const data = () => ({ devices: studio.devices(), state: studio.state(), exercises: exercises.list(), exerciseState: exercises.state(), status: status() });
  const done = (fn) => async (req) => {
    await fn(req);
    return { ok: true };
  };
  app.get('/api/data', data);
  app.post('/api/discover', async () => studio.applyDiscovery(await discover()));
  app.post('/api/off', done(() => {
    exercises.stopAll();
    return studio.allOff();
  }));

  app.post('/api/devices', { schema: { body: schemas.device } }, (req) => studio.addDevice(req.body.host));
  app.delete('/api/devices/:id', done((req) => studio.removeDevice(req.params.id)));
  app.get('/api/devices/:id/library', (req) => studio.library(req.params.id));
  app.post('/api/devices/:id/light', { schema: { body: schemas.light } }, done((req) => studio.setLight(req.params.id, req.body)));
  app.get('/api/devices/:id/snapshot', (req) => studio.snapshot(req.params.id));
  app.post('/api/devices/:id/snapshot', { schema: { body: schemas.snapshot } }, done((req) => studio.restore(req.params.id, req.body)));

  for (const [url, save] of [['presets', 'savePreset'], ['playlists', 'savePlaylist']]) {
    const schema = { body: url === 'presets' ? schemas.preset : schemas.playlist };
    app.post(`/api/devices/:id/${url}`, { schema }, (req) => studio[save](req.params.id, req.body));
    app.put(`/api/devices/:id/${url}/:pid`, { schema }, (req) => studio[save](req.params.id, req.body, Number(req.params.pid)));
  }
  app.post('/api/devices/:id/presets/:pid/activate', done((req) => studio.activate(req.params.id, Number(req.params.pid))));
  app.delete('/api/devices/:id/presets/:pid', done((req) => studio.deletePreset(req.params.id, Number(req.params.pid))));

  app.post('/api/exercises', { schema: { body: schemas.exercise } }, (req) => exercises.save(req.body));
  app.put('/api/exercises/:id', { schema: { body: schemas.exercise } }, (req) => exercises.save(req.body, req.params.id));
  app.delete('/api/exercises/:id', done((req) => exercises.remove(req.params.id)));
  app.post('/api/exercises/:id/:command', { schema: { body: schemas.command } }, done((req) => exercises.command(req.params.id, req.params.command, req.body.value)));

  // ---- live updates ----
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  const viewers = new WebSocketServer({ noServer: true, maxPayload: 1024 });
  app.server.on('upgrade', (req, socket, head) => {
    const url = req.url.split('?')[0];
    const view = url.match(/\/view\/([0-9a-f]+)$/);
    if (!allowed(req) || !(view || url.endsWith('/ws'))) return socket.destroy();
    if (view) viewers.handleUpgrade(req, socket, head, (ws) => watch(ws, studio.connections.get(view[1])));
    else wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws));
  });
  /** Stuurt het live beeld van een toestel door naar de browser. */
  const watch = (ws, device) => {
    ws.on('error', () => {});
    if (!device) return ws.close();
    const forward = (frame) => ws.readyState === ws.OPEN && ws.bufferedAmount < 65536 && ws.send(frame);
    device.on('frame', forward);
    device.watch(1);
    ws.on('close', () => {
      device.off('frame', forward);
      device.watch(-1);
    });
  };
  const broadcast = (msg) => {
    const text = JSON.stringify(msg);
    for (const ws of wss.clients) if (ws.readyState === ws.OPEN) ws.send(text);
  };
  wss.on('connection', (ws) => {
    ws.on('error', (err) => log.warn(`WebSocket: ${err.message}`));
    ws.on('message', async (raw) => {
      try {
        const msg = JSON.parse(raw);
        if (msg.type === 'live') await studio.live(msg.device, msg.state);
      } catch (err) {
        ws.send(JSON.stringify({ type: 'error', message: err.message }));
      }
    });
  });
  let pending = null;
  studio.on('state', () => {
    pending ??= setTimeout(() => {
      pending = null;
      broadcast({ type: 'state', state: studio.state() });
    }, 60);
  });
  studio.on('data', () => broadcast({ type: 'data' }));
  exercises.on('data', () => broadcast({ type: 'data' }));
  exercises.on('state', () => broadcast({ type: 'exercises', state: exercises.state() }));
  const pushStatus = () => broadcast({ type: 'status', status: status() });

  studio.start();
  const port = await findPort();
  await app.listen({ port, host: '0.0.0.0' });
  log.info(`WLED Studio ${version} luistert op poort ${port}`);

  let stopping = false;
  const connectMqtt = async () => {
    try {
      const options = await findMqtt();
      if (options) {
        ha = new HaMqtt(studio, exercises, options, version, log);
        ha.onStatus = pushStatus;
        return;
      }
      mqttHint = 'Geen MQTT ingesteld';
    } catch (err) {
      if (!mqttHint) log.warn(`Geen MQTT-dienst gevonden (${err.message}). Installeer de Mosquitto-app om presets in Home Assistant te gebruiken.`);
      mqttHint = 'Geen MQTT-broker gevonden. Installeer de app "Mosquitto broker" in Home Assistant.';
      if (!stopping) setTimeout(connectMqtt, 30000).unref();
    }
    pushStatus();
  };
  await connectMqtt();

  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    setTimeout(() => process.exit(1), 5000).unref();
    exercises.stopAll();
    studio.stop();
    for (const ws of [...wss.clients, ...viewers.clients]) ws.terminate();
    await ha?.stop();
    await app.close();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((err) => {
  log.error(err.stack);
  process.exit(1);
});
