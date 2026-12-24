'use strict';
const os = require('node:os');
const mdns = require('multicast-dns');

const SERVICE = '_wled._tcp.local';

/** Haalt toestellen uit een mDNS-antwoord: [{ ip, name, mac }]. */
function parseResponse(packet, sender) {
  const records = [...(packet.answers ?? []), ...(packet.additionals ?? [])];
  return records.filter((r) => r.type === 'PTR' && r.name.toLowerCase() === SERVICE).map((ptr) => {
    const srv = records.find((r) => r.type === 'SRV' && r.name === ptr.data);
    const a = records.find((r) => r.type === 'A' && (!srv || r.name === srv.data.target));
    const txt = records.find((r) => r.type === 'TXT' && r.name === ptr.data);
    const mac = [txt?.data ?? []].flat().map(String).find((t) => t.startsWith('mac='))?.slice(4).toLowerCase();
    return { ip: a?.data ?? sender, name: ptr.data.slice(0, -SERVICE.length - 1), mac };
  });
}

/** Zoekt WLED-toestellen op alle gewone netwerkkaarten. */
async function discover(ms = 3000) {
  const found = new Map();
  const addresses = Object.entries(os.networkInterfaces())
    .filter(([name]) => !/^(docker|hassio|veth|br-)/.test(name))
    .flatMap(([, list]) => list).filter((a) => a.family === 'IPv4' && !a.internal).map((a) => a.address);
  const sockets = addresses.map((address) => {
    const socket = mdns({ interface: address, reuseAddr: true });
    socket.on('error', () => {});
    socket.on('warning', () => {});
    socket.on('response', (packet, rinfo) => {
      for (const d of parseResponse(packet, rinfo.address)) found.set(d.ip, { ...found.get(d.ip), ...d });
    });
    return socket;
  });
  const ask = () => sockets.forEach((s) => s.query([{ name: SERVICE, type: 'PTR' }], () => {}));
  ask();
  const again = setTimeout(ask, ms / 3);
  await new Promise((r) => setTimeout(r, ms));
  clearTimeout(again);
  sockets.forEach((s) => s.destroy());
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}

module.exports = { discover, parseResponse };
