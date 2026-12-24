'use strict';
const mqtt = require('mqtt');
const { OFF_NAME } = require('./studio');

const BASE = 'wled_studio';
const DISCOVERY = 'homeassistant';
const AVAILABILITY = `${BASE}/status`;

const slug = (s) =>
  s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'naamloos';
const deviceName = (d) => (/^wled/i.test(d.name) ? d.name : `WLED ${d.name}`);

/** Unieke naam per preset: WLED zelf laat dubbele namen toe, een keuzelijst in Home Assistant niet. */
function optionNames(presets) {
  const count = new Map();
  for (const p of presets) count.set(p.name, (count.get(p.name) ?? 0) + 1);
  return new Map(presets.map((p) => [p.id, count.get(p.name) > 1 || p.name === OFF_NAME ? `${p.name} (${p.id})` : p.name]));
}

const PHASES = { idle: 'Stil', run: 'Loopt', end: 'Afgelopen' };

/** Maakt timers bedienbaar en presets als scenes en als keuzelijst beschikbaar in Home Assistant (MQTT discovery). */
class HaMqtt {
  constructor(studio, timers, options, version, log = console) {
    this.studio = studio;
    this.timers = timers;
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
    for (const source of [studio, timers]) {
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
    if (id === 'timer') {
      if (pid === 'start') return this.timers.start(kind);
      if (pid === 'stop') return this.timers.stop(kind);
      return this.timers.setSeconds(kind, Number(payload));
    }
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

  #timerEntities() {
    return this.timers.list().flatMap((t) => {
      const base = `${BASE}/timer/${t.id}`;
      const entity = (domain, key, cfg) => ({
        topic: `${DISCOVERY}/${domain}/${BASE}/timer_${t.id}_${key}/config`,
        config: {
          ...cfg, unique_id: `${BASE}_timer_${t.id}_${key}`, default_entity_id: `${domain}.wled_timer_${slug(t.name)}_${key}`,
          availability_topic: AVAILABILITY,
          device: { identifiers: [`${BASE}_timer_${t.id}`], name: `WLED timer ${t.name}`, manufacturer: 'WLED Studio', model: 'Timer' },
          origin: { name: 'WLED Studio', sw_version: this.version },
        },
      });
      return [
        entity('button', 'start', { name: 'Start', icon: 'mdi:timer-play-outline', command_topic: `${base}/start/set` }),
        entity('button', 'stop', { name: 'Stop', icon: 'mdi:timer-stop-outline', command_topic: `${base}/stop/set` }),
        entity('number', 'duur', {
          name: 'Duur', icon: 'mdi:timer-cog-outline', min: 1, max: 3600, step: 1, mode: 'box', unit_of_measurement: 's', device_class: 'duration',
          command_topic: `${base}/seconds/set`, state_topic: `${base}/seconds`,
        }),
        entity('sensor', 'resterend', {
          name: 'Resterend', icon: 'mdi:timer-sand', unit_of_measurement: 's', device_class: 'duration', state_topic: `${base}/remaining`,
        }),
        entity('sensor', 'toestand', { name: 'Toestand', icon: 'mdi:timer-outline', device_class: 'enum', options: Object.values(PHASES), state_topic: `${base}/phase` }),
      ];
    });
  }

  publishAll() {
    if (!this.connected) return;
    const entities = [...this.#entities(), ...this.#timerEntities()];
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
    const timers = this.timers.state();
    for (const t of this.timers.list()) {
      put(`${BASE}/timer/${t.id}/seconds`, String(t.seconds));
      put(`${BASE}/timer/${t.id}/remaining`, String(timers[t.id].remaining));
      put(`${BASE}/timer/${t.id}/phase`, PHASES[timers[t.id].phase]);
    }
  }

  async stop() {
    this.stopping = true;
    if (this.connected) await this.client.publishAsync(AVAILABILITY, 'offline', { retain: true, qos: 1 });
    await this.client.endAsync(true);
  }
}

module.exports = { HaMqtt, slug, optionNames };
