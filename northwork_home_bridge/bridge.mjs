// Northwork Home bridge for Home Assistant.
//
// Runs next to Home Assistant (as an add-on, or as a small Node program) and connects OUT to Northwork Home, so
// nothing on the home network has to be opened to the internet. It sends the supported entities and their state
// changes, and carries out only these service calls when Northwork Home asks: turn lights, switches and fans on or off,
// lock and unlock, set thermostats, and move covers.
//
// Settings (add-on options, or environment variables when run on its own):
//   northwork_token / NORTHWORK_TOKEN    the bridge token from Northwork Home (Settings → Connections)
//   northwork_server / NORTHWORK_SERVER  default https://home.northwork.app
//   HA_URL / HA_TOKEN                    only when not running as an add-on: Home Assistant address and a long-lived token

import { readFileSync } from 'node:fs';

const VERSION = '1.0.1';

function settings() {
  let opts = {};
  try {
    opts = JSON.parse(readFileSync('/data/options.json', 'utf8'));
  } catch {
    // not an add-on
  }
  const supervisor = process.env.SUPERVISOR_TOKEN;
  const server = (opts.northwork_server || process.env.NORTHWORK_SERVER || 'https://home.northwork.app').replace(/\/+$/, '');
  return {
    // Pasted tokens often carry spaces, line breaks or quotes; keep only the token itself
    token: String(opts.northwork_token || process.env.NORTHWORK_TOKEN || '').trim().replace(/^["']|["']$/g, ''),
    server,
    haUrl: supervisor ? 'ws://supervisor/core/websocket' : (process.env.HA_URL || 'http://homeassistant.local:8123').replace(/^http/, 'ws').replace(/\/+$/, '') + (process.env.HA_URL?.endsWith('/api/websocket') ? '' : '/api/websocket'),
    haToken: supervisor || process.env.HA_TOKEN || '',
  };
}

const ALLOWED = {
  light: ['turn_on', 'turn_off'],
  switch: ['turn_on', 'turn_off'],
  input_boolean: ['turn_on', 'turn_off'],
  fan: ['turn_on', 'turn_off', 'set_percentage'],
  lock: ['lock', 'unlock'],
  climate: ['set_hvac_mode', 'set_temperature'],
  cover: ['open_cover', 'close_cover', 'set_cover_position'],
};
const SENSOR_CLASSES = new Set(['temperature', 'humidity']);
const BINARY_CLASSES = new Set(['door', 'window', 'garage_door', 'opening', 'motion', 'occupancy', 'presence', 'moisture']);
// Only the attributes Northwork Home uses leave the house
const ATTRS = ['friendly_name', 'device_class', 'unit_of_measurement', 'brightness', 'color_temp_kelvin', 'color_temp', 'current_power_w', 'power', 'battery_level', 'temperature', 'current_temperature', 'current_humidity', 'hvac_action', 'hvac_modes', 'current_position', 'percentage'];

export function supported(entity) {
  const domain = entity.entity_id.split('.')[0];
  const dc = entity.attributes?.device_class;
  if (domain in ALLOWED) return true;
  if (domain === 'binary_sensor') return BINARY_CLASSES.has(dc);
  if (domain === 'sensor') return SENSOR_CLASSES.has(dc);
  return false;
}

export function slim(entity, registry) {
  const attributes = {};
  for (const k of ATTRS) if (entity.attributes?.[k] !== undefined) attributes[k] = entity.attributes[k];
  const reg = registry?.get(entity.entity_id);
  return { entity_id: entity.entity_id, state: entity.state, attributes, area_id: reg?.area_id ?? null, device_id: reg?.device_id ?? null };
}

export function allowedCall(msg) {
  if (!msg || typeof msg.domain !== 'string' || typeof msg.service !== 'string' || typeof msg.entity_id !== 'string') return false;
  if (!ALLOWED[msg.domain]?.includes(msg.service)) return false;
  // The entity must belong to the domain being called
  return msg.entity_id.startsWith(`${msg.domain}.`) && /^[a-z_]+\.[a-z0-9_]+$/.test(msg.entity_id);
}

const log = (...a) => console.log(new Date().toISOString(), ...a);

/** A WebSocket client for Home Assistant with request/response ids */
class HomeAssistant {
  constructor(url, token, onEvent, onReady) {
    Object.assign(this, { url, token, onEvent, onReady, id: 0, waiting: new Map(), ws: null, retry: 0 });
  }
  connect() {
    const ws = (this.ws = new WebSocket(this.url));
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.type === 'auth_required') ws.send(JSON.stringify({ type: 'auth', access_token: this.token }));
      else if (m.type === 'auth_ok') {
        this.retry = 0;
        log('Connected to Home Assistant', m.ha_version);
        this.version = m.ha_version;
        this.onReady();
      } else if (m.type === 'auth_invalid') log('Home Assistant refused the access token');
      else if (m.type === 'event') this.onEvent(m.event);
      else if (m.type === 'result' && this.waiting.has(m.id)) {
        const w = this.waiting.get(m.id);
        this.waiting.delete(m.id);
        m.success ? w.resolve(m.result) : w.reject(new Error(m.error?.message || 'Home Assistant error'));
      }
    };
    ws.onclose = () => {
      for (const w of this.waiting.values()) w.reject(new Error('Disconnected'));
      this.waiting.clear();
      const wait = Math.min(60_000, 1000 * 2 ** this.retry++);
      log(`Home Assistant connection closed; retrying in ${Math.round(wait / 1000)} s`);
      setTimeout(() => this.connect(), wait);
    };
    ws.onerror = () => {};
  }
  send(msg) {
    return new Promise((resolve, reject) => {
      if (this.ws?.readyState !== WebSocket.OPEN) return reject(new Error('Home Assistant is not connected'));
      const id = ++this.id;
      this.waiting.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, ...msg }));
      setTimeout(() => {
        if (this.waiting.has(id)) {
          this.waiting.delete(id);
          reject(new Error('Home Assistant did not answer'));
        }
      }, 15_000);
    });
  }
}

/** The outgoing connection to Northwork Home */
class Northwork {
  constructor(server, token, onCall, onOpen) {
    Object.assign(this, { url: server.replace(/^http/, 'ws') + '/api/bridge/connect', token, onCall, onOpen, ws: null, retry: 0 });
  }
  connect() {
    const ws = (this.ws = new WebSocket(this.url, { headers: { Authorization: `Bearer ${this.token}`, 'User-Agent': `NorthworkHomeBridge/${VERSION}` } }));
    ws.onopen = () => {
      this.retry = 0;
      log('Connected to Northwork Home');
      this.ping = setInterval(() => ws.readyState === WebSocket.OPEN && ws.send('ping'), 30_000);
      this.onOpen();
    };
    ws.onmessage = (e) => {
      if (e.data === 'pong') return;
      try {
        const m = JSON.parse(e.data);
        if (m.t === 'call') this.onCall(m);
      } catch {
        // ignore
      }
    };
    ws.onclose = (e) => {
      clearInterval(this.ping);
      if (e.code === 4010) return log('This bridge was removed in Northwork Home. Stopping.');
      if (e.code === 1006 && this.retry === 0) log('Could not reach Northwork Home, or the token was refused. If this keeps happening, create a new token in Northwork Home.');
      const wait = Math.min(60_000, 1000 * 2 ** this.retry++);
      log(`Northwork Home connection closed (${e.code}); retrying in ${Math.round(wait / 1000)} s`);
      setTimeout(() => this.connect(), wait);
    };
    ws.onerror = () => {};
  }
  send(m) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(m));
  }
}

export function start(cfg = settings()) {
  if (!cfg.token) {
    log('No bridge token yet. In Northwork Home, open Connections, choose Connect Home Assistant and copy the token.');
    log('Then paste it into this app\'s Configuration tab as northwork_token, select Save, and start the app again.');
    process.exit(1);
  }
  if (!/^nwhb_[A-Za-z0-9_-]{20,60}$/.test(cfg.token)) {
    log('The bridge token is not valid. It starts with nwhb_. Copy it again from Northwork Home (Connections), paste it into');
    log('this app\'s Configuration tab as northwork_token, select Save, and start the app again.');
    process.exit(1);
  }
  if (!cfg.haToken) {
    log('No Home Assistant access. Run this as a Home Assistant app, or set HA_URL and HA_TOKEN.');
    process.exit(1);
  }
  let registry = new Map();
  let tempUnit = '°C';
  const nw = new Northwork(cfg.server, cfg.token, onCall, () => sync());
  const ha = new HomeAssistant(cfg.haUrl, cfg.haToken, onEvent, async () => {
    await ha.send({ type: 'subscribe_events', event_type: 'state_changed' }).catch((e) => log('Subscribe failed', e.message));
    await sync();
  });

  async function sync() {
    if (ha.ws?.readyState !== WebSocket.OPEN || nw.ws?.readyState !== WebSocket.OPEN) return;
    try {
      const [states, areas, entities, config] = await Promise.all([
        ha.send({ type: 'get_states' }),
        ha.send({ type: 'config/area_registry/list' }).catch(() => []),
        ha.send({ type: 'config/entity_registry/list' }).catch(() => []),
        ha.send({ type: 'get_config' }).catch(() => ({})),
      ]);
      const devices = await ha.send({ type: 'config/device_registry/list' }).catch(() => []);
      const deviceArea = new Map(devices.map((d) => [d.id, d.area_id]));
      registry = new Map(entities.map((e) => [e.entity_id, { area_id: e.area_id || deviceArea.get(e.device_id) || null, device_id: e.device_id || null }]));
      tempUnit = config?.unit_system?.temperature || '°C';
      nw.send({ t: 'hello', version: VERSION, haVersion: ha.version, tempUnit });
      const list = states.filter(supported).map((s) => slim(s, registry));
      nw.send({ t: 'sync', areas: areas.map((a) => ({ area_id: a.area_id, name: a.name })), entities: list });
      log(`Shared ${list.length} entities with Northwork Home`);
    } catch (e) {
      log('Sync failed', e.message);
    }
  }

  function onEvent(event) {
    const s = event?.data?.new_state;
    if (event?.event_type !== 'state_changed' || !s || !supported(s)) return;
    nw.send({ t: 'state', entity: slim(s, registry) });
  }

  async function onCall(m) {
    if (!allowedCall(m)) {
      log('Refused a call that is not allowed:', m?.domain, m?.service);
      return nw.send({ t: 'result', reqId: m?.reqId, ok: false, error: 'not_allowed' });
    }
    try {
      await ha.send({ type: 'call_service', domain: m.domain, service: m.service, service_data: m.data ?? {}, target: { entity_id: m.entity_id } });
      nw.send({ t: 'result', reqId: m.reqId, ok: true });
    } catch (e) {
      nw.send({ t: 'result', reqId: m.reqId, ok: false, error: e.message });
    }
  }

  ha.connect();
  nw.connect();
  return { ha, nw };
}

if (import.meta.url === `file://${process.argv[1]}`) start();
