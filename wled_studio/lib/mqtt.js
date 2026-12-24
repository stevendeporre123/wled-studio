'use strict';
const mqtt = require('mqtt');
const { OFF_NAME } = require('./studio');
const { slug } = require('./slug');
const { KINDS } = require('../public/exercise');

const BASE = 'wled_studio';
const DISCOVERY = 'homeassistant';
const AVAILABILITY = `${BASE}/status`;

const deviceName = (d) => (/^wled/i.test(d.name) ? d.name : `WLED ${d.name}`);

/** Unieke naam per preset: WLED zelf laat dubbele namen toe, een keuzelijst in Home Assistant niet. */
function optionNames(presets) {
  const count = new Map();
  for (const p of presets) count.set(p.name, (count.get(p.name) ?? 0) + 1);
  return new Map(presets.map((p) => [p.id, count.get(p.name) > 1 || p.name === OFF_NAME ? `${p.name} (${p.id})` : p.name]));
}

const PHASES = { idle: 'Stil', run: 'Loopt', end: 'Afgelopen' };

/** Maakt oefeningen bedienbaar en presets als scenes en als keuzelijst beschikbaar in Home Assistant (MQTT discovery). */
class HaMqtt {
  constructor(studio, exercises, options, version, log = console) {
    this.studio = studio;
    this.exercises = exercises;
    this.version = version;
    this.log = log;
    this.connected = false;
    this.error = null;
    this.onStatus = () => {};
    this.sent = new Map(); // laatst gestuurde toestanden
    this.client = mqtt.connect(options.url, {
      username: options.username || undefined,
      password: options.password || undefined,
      clientId: `${BASE}_${Math.random().toString(16).slice(2, 10)}`,
      will: { topic: AVAILABILITY, payload: 'offline', retain: true, qos: 1 },
    });
    this.client.on('connect', () => this.#onConnect());
    this.client.on('close', () => this.#setStatus(false));
    this.client.on('error', (err) => {
      if (this.error !== err.message) this.log.error(`MQTT: ${err.message}`);
      this.#setStatus(false, err.message);
    });
    this.client.on('message', async (topic, payload) => {
      try {
        await this.#onMessage(topic, payload.toString());
      } catch (err) {
        this.log.warn(`MQTT-commando op ${topic} genegeerd: ${err.message}`);
      }
    });
    for (const source of [studio, exercises]) {
      source.on('data', () => this.publishAll());
      source.on('state', () => this.publishState());
    }
  }

  #setStatus(connected, error = this.error) {
    const next = connected ? null : error;
    if (this.connected === connected && this.error === next) return;
    this.connected = connected;
    this.error = next;
    this.onStatus();
  }

  #onConnect() {
    this.log.info('Verbonden met MQTT');
    this.#setStatus(true, null);
    this.client.subscribe([`${BASE}/+/active/set`, `${BASE}/+/preset/+/set`, `${BASE}/timer/+/+/set`, `${DISCOVERY}/status`, AVAILABILITY], { qos: 1 });
    this.publishAll();
    this.client.publish(AVAILABILITY, 'online', { retain: true, qos: 1 });
  }

  #onMessage(topic, payload) {
    if (topic === `${DISCOVERY}/status`) {
      if (payload === 'online') this.publishAll();
      return;
    }
    if (topic === AVAILABILITY) {
      // De broker kan het "offline"-bericht van een vorige, verbroken verbinding nog nasturen.
      if (payload === 'offline' && !this.stopping) this.client.publish(AVAILABILITY, 'online', { retain: true, qos: 1 });
      return;
    }
    const [, id, kind, pid] = topic.split('/');
    if (id === 'timer') return this.exercises.command(kind, pid, payload);
    if (kind === 'preset' && pid === 'save') return this.studio.putPreset(id, JSON.parse(payload));
    if (kind === 'preset') return this.studio.activate(id, Number(pid));
    if (payload === OFF_NAME) return this.studio.setLight(id, { on: false });
    const device = this.studio.devices().find((d) => d.id === id);
    const match = [...optionNames(device?.presets ?? [])].find(([, name]) => name === payload);
    if (!match) throw new Error(`onbekende preset "${payload}"`);
    return this.studio.activate(id, match[0]);
  }

  #entities() {
    return this.studio.devices().filter((d) => d.loaded).flatMap((d) => {
      const names = optionNames(d.presets);
      const prefix = slug(deviceName(d));
      const common = {
        availability: [{ topic: AVAILABILITY }, { topic: `${BASE}/${d.id}/status` }],
        availability_mode: 'all',
        device: {
          identifiers: [`${BASE}_${d.id}`], name: deviceName(d), manufacturer: 'WLED Studio', model: 'WLED-presets', sw_version: d.info?.ver,
        },
        origin: { name: 'WLED Studio', sw_version: this.version },
      };
      const entity = (domain, key, cfg) => ({
        topic: `${DISCOVERY}/${domain}/${BASE}/${d.id}_${key}/config`,
        config: { ...cfg, ...common, unique_id: `${BASE}_${d.id}_${key}`, default_entity_id: `${domain}.${prefix}_${slug(cfg.name)}` },
      });
      return [
        entity('select', 'active', {
          name: 'Actieve preset', icon: 'mdi:palette-swatch', options: [OFF_NAME, ...names.values()],
          command_topic: `${BASE}/${d.id}/active/set`, state_topic: `${BASE}/${d.id}/active/state`,
        }),
        ...d.presets.map((p) => entity('scene', `preset_${p.id}`, {
          name: names.get(p.id), icon: p.type === 'playlist' ? 'mdi:playlist-play' : 'mdi:led-strip-variant',
          payload_on: 'ON', command_topic: `${BASE}/${d.id}/preset/${p.id}/set`,
        })),
      ];
    });
  }

  #exerciseEntities() {
    return this.exercises.list().flatMap((ex) => {
      const { word } = KINDS[ex.kind];
      const base = `${BASE}/timer/${ex.id}`;
      const entity = (domain, key, cfg) => ({
        topic: `${DISCOVERY}/${domain}/${BASE}/timer_${ex.id}_${key}/config`,
        config: {
          ...cfg, unique_id: `${BASE}_timer_${ex.id}_${key}`, default_entity_id: `${domain}.wled_${word}_${ex.slug}_${key}`,
          availability_topic: AVAILABILITY,
          device: { identifiers: [`${BASE}_timer_${ex.id}`], name: `WLED ${word} ${ex.name}`, manufacturer: 'WLED Studio', model: KINDS[ex.kind].label },
          origin: { name: 'WLED Studio', sw_version: this.version },
        },
      });
      const button = (key, name, icon, command = key) => entity('button', key, { name, icon, command_topic: `${base}/${command}/set` });
      const seconds = { unit_of_measurement: 's', device_class: 'duration' };
      const number = (key, name, icon, topic, min, max, extra) =>
        entity('number', key, { name, icon, min, max, step: 1, mode: 'box', command_topic: `${base}/${topic}/set`, state_topic: `${base}/${topic}`, ...extra });
      const sensor = (key, name, icon, topic, extra) => entity('sensor', key, { name, icon, state_topic: `${base}/${topic}`, ...extra });
      if (ex.kind === 'react') return [button('reageer', 'Reageer', 'mdi:flash', 'trigger')];
      const kind = {
        timer: () => [number('duur', 'Duur', 'mdi:timer-cog-outline', 'seconds', 1, 3600, seconds), sensor('resterend', 'Resterend', 'mdi:timer-sand', 'remaining', seconds)],
        counter: () => [button('tel', 'Tel', 'mdi:plus-one', 'count'), number('doel', 'Doel', 'mdi:flag-checkered', 'goal', 1, 1000), sensor('stand', 'Stand', 'mdi:counter', 'count')],
        heart: () => [
          number('hartslag', 'Hartslag', 'mdi:heart-pulse', 'bpm', 0, 250, { unit_of_measurement: 'bpm' }), sensor('zone', 'Zone', 'mdi:heart-flash', 'zone')],
        pacer: () => [
          number('tempo', 'Starttempo', 'mdi:speedometer', 'speed', 1, 25, { step: 0.1, unit_of_measurement: 'km/h' }),
          sensor('snelheid', 'Snelheid nu', 'mdi:run-fast', 'current', { unit_of_measurement: 'km/h', suggested_display_precision: 1 }),
          sensor('niveau', 'Niveau', 'mdi:stairs-up', 'level'), sensor('banen', 'Banen', 'mdi:swap-horizontal', 'count'),
          sensor('afstand', 'Afstand', 'mdi:map-marker-distance', 'distance', { unit_of_measurement: 'm', device_class: 'distance' }),
        ],
        tap: () => [
          button('tik', 'Tik', 'mdi:gesture-tap', 'hit'),
          ...ex.strips.map((_, i) => entity('button', `knop_${i + 1}`, { name: `Knop ${i + 1}`, icon: 'mdi:gesture-tap-button', command_topic: `${base}/hit/set`, payload_press: String(i + 1) })),
          number('rondes', 'Rondes', 'mdi:flag-checkered', 'goal', 1, 1000), sensor('stand', 'Stand', 'mdi:counter', 'count'),
          sensor('reactietijd', 'Reactietijd', 'mdi:timer-outline', 'reaction', { ...seconds, suggested_display_precision: 2 }),
          sensor('gemiddelde', 'Gemiddelde reactietijd', 'mdi:chart-bell-curve', 'average', { ...seconds, suggested_display_precision: 2 }),
        ],
      }[ex.kind]();
      return [
        button('start', 'Start', 'mdi:timer-play-outline'), button('stop', 'Stop en reset', 'mdi:timer-stop-outline'), ...kind,
        sensor('toestand', 'Toestand', 'mdi:list-status', 'phase', { device_class: 'enum', options: Object.values(PHASES) }),
      ];
    });
  }

  publishAll() {
    if (!this.connected) return;
    const entities = [...this.#entities(), ...this.#exerciseEntities()];
    const topics = entities.map((e) => e.topic);
    const runtime = this.studio.runtime;
    // Verwijderde entiteiten telkens opnieuw wissen: Home Assistant of de broker kan bij het verwijderen offline geweest zijn.
    const removed = [...new Set([...runtime.data.removed, ...runtime.data.published])].filter((t) => !topics.includes(t)).slice(-500);
    for (const old of removed) this.client.publish(old, '', { retain: true, qos: 1 });
    runtime.data.removed = removed;
    for (const e of entities) this.client.publish(e.topic, JSON.stringify(e.config), { retain: true, qos: 1 });
    runtime.data.published = topics;
    runtime.saveSoon();
    this.sent.clear();
    this.publishState();
  }

  publishState() {
    if (!this.connected) return;
    const states = this.studio.state();
    const put = (topic, payload) => {
      if (this.sent.get(topic) === payload) return;
      this.sent.set(topic, payload);
      this.client.publish(topic, payload, { retain: true });
    };
    for (const d of this.studio.devices()) {
      const s = states[d.id];
      put(`${BASE}/${d.id}/status`, s?.online ? 'online' : 'offline');
      if (s?.online) put(`${BASE}/${d.id}/active/state`, s.on ? optionNames(d.presets).get(s.active) ?? 'None' : OFF_NAME);
    }
    const progress = this.exercises.state();
    for (const ex of this.exercises.list()) {
      const p = progress[ex.id];
      const values = {
        timer: { seconds: ex.seconds, remaining: p.remaining }, counter: { goal: ex.goal, count: p.count }, react: {}, heart: { bpm: p.bpm, zone: p.zone },
        pacer: { speed: ex.speed, current: p.speed?.toFixed(1), level: p.level, count: p.count, distance: p.distance },
        tap: { goal: ex.goal, count: p.count, reaction: p.reaction?.toFixed(3) ?? 'None', average: p.average?.toFixed(3) ?? 'None' },
      }[ex.kind];
      if (ex.kind !== 'react') values.phase = PHASES[p.phase];
      for (const [topic, value] of Object.entries(values)) put(`${BASE}/timer/${ex.id}/${topic}`, String(value));
    }
  }

  async stop() {
    this.stopping = true;
    if (this.connected) await this.client.publishAsync(AVAILABILITY, 'offline', { retain: true, qos: 1 });
    await this.client.endAsync(true);
  }
}

module.exports = { HaMqtt, optionNames };
