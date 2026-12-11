/**
 * Night 4's network map: an SVG drawing of Kestrel's network with traffic
 * moving along the links.
 *
 *   Ambient traffic   small green packets on normal routes, all night.
 *   attack()          a red packet follows an attempt's route. It either
 *                     stops at the device that blocked it (a burst and a
 *                     "Blocked" tag there) or reaches the end and turns
 *                     the target red.
 *   deploy()          a pulse runs out from the firewall or ns1.
 *
 * With reduce motion nothing moves: routes light up for a moment and the
 * device states change. The map is decorative; everything it shows is also
 * written in the console's activity log.
 */

import { motionOK } from "../settings.js";

const NS = "http://www.w3.org/2000/svg";
const WIDTH = 1000;
const HEIGHT = 260;

let svg = null;
let layers = null;
let nodes = new Map(); // id -> { x, y, group }
let ambientRoutes = [];
let ambientTimer = 0;
let packets = [];
let raf = 0;

function make(tag, attrs = {}, parent = null) {
  const node = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  if (parent) parent.append(node);
  return node;
}

function text(parent, value, attrs) {
  const t = make("text", attrs, parent);
  t.textContent = value;
  return t;
}

function linkKey(a, b) {
  return [a, b].sort().join("|");
}

/** Draw the map from night4.json's `net` into the <svg> with the given id. */
export function buildMap(container, net) {
  stopAll();
  svg = container;
  svg.replaceChildren();
  svg.setAttribute("viewBox", `0 0 ${WIDTH} ${HEIGHT}`);
  layers = {
    links: make("g", { class: "nm-links" }, svg),
    pulses: make("g", { class: "nm-pulses" }, svg),
    nodes: make("g", { class: "nm-nodes" }, svg),
    packets: make("g", { class: "nm-packets" }, svg),
    tags: make("g", { class: "nm-tags" }, svg),
  };
  nodes = new Map();
  for (const n of net.nodes) nodes.set(n.id, { ...n });

  for (const [a, b] of net.links) {
    const A = nodes.get(a);
    const B = nodes.get(b);
    make("line", { class: "nm-link", "data-link": linkKey(a, b), x1: A.x, y1: A.y, x2: B.x, y2: B.y }, layers.links);
  }

  for (const n of nodes.values()) {
    const g = make("g", { class: `nm-node nm-${n.kind}${n.target ? " is-target" : ""}`, "data-node": n.id, transform: `translate(${n.x} ${n.y})` }, layers.nodes);
    make("circle", { class: "nm-halo", r: 34 }, g);
    if (n.kind === "cloud") {
      make("ellipse", { class: "nm-body", rx: 46, ry: 22 }, g);
    } else if (n.kind === "fw") {
      make("rect", { class: "nm-body", x: -34, y: -20, width: 68, height: 40, rx: 3 }, g);
      for (const y of [-8, 4]) make("line", { class: "nm-brick", x1: -34, y1: y, x2: 34, y2: y }, g);
      make("line", { class: "nm-brick", x1: -10, y1: -20, x2: -10, y2: -8 }, g);
      make("line", { class: "nm-brick", x1: 12, y1: -8, x2: 12, y2: 4 }, g);
      make("line", { class: "nm-brick", x1: -10, y1: 4, x2: -10, y2: 20 }, g);
    } else if (n.kind === "staff") {
      make("rect", { class: "nm-body", x: -40, y: -18, width: 80, height: 36, rx: 18 }, g);
    } else {
      make("rect", { class: "nm-body", x: -36, y: -20, width: 72, height: 40, rx: 4 }, g);
      make("circle", { class: "nm-led", cx: 26, cy: -11, r: 3 }, g);
    }
    text(g, n.label, { class: "nm-label", y: n.kind === "fw" ? 36 : 6, "text-anchor": "middle" });
    if (n.sub) text(g, n.sub, { class: "nm-sub", y: n.kind === "fw" ? 50 : 34, "text-anchor": "middle" });
    n.group = g;
  }
  ambientRoutes = net.ambient ?? [];
}

/* ---------- Packet animation ---------- */

function pointsFor(route) {
  return route.map((id) => nodes.get(id)).filter(Boolean);
}

function routeLength(points) {
  let total = 0;
  for (let i = 1; i < points.length; i++) total += Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
  return total;
}

function pointAt(points, distance) {
  let left = distance;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    const seg = Math.hypot(b.x - a.x, b.y - a.y);
    if (left <= seg) {
      const t = seg ? left / seg : 0;
      return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
    }
    left -= seg;
  }
  const last = points.at(-1);
  return { x: last.x, y: last.y };
}

function frame(now) {
  raf = 0;
  packets = packets.filter((p) => {
    const t = Math.min(1, (now - p.start) / p.ms);
    const at = pointAt(p.points, p.length * t);
    p.node.setAttribute("cx", at.x.toFixed(1));
    p.node.setAttribute("cy", at.y.toFixed(1));
    if (t >= 1) {
      p.node.remove();
      p.done?.();
      return false;
    }
    return true;
  });
  if (packets.length) raf = requestAnimationFrame(frame);
}

/** Send one packet along a route. Resolves when it arrives. */
function sendPacket(route, { kind = "ok", speed = 0.32 } = {}) {
  return new Promise((resolve) => {
    if (!svg || !motionOK()) return resolve();
    const points = pointsFor(route);
    if (points.length < 2) return resolve();
    const length = routeLength(points);
    const node = make("circle", { class: `nm-packet is-${kind}`, r: kind === "ok" ? 3.5 : 6, cx: points[0].x, cy: points[0].y }, layers.packets);
    packets.push({ node, points, length, start: performance.now(), ms: length / speed, done: resolve });
    if (!raf) raf = requestAnimationFrame(frame);
  });
}

function nodeGroup(id) {
  return nodes.get(id)?.group ?? null;
}

function flashClass(target, className, ms) {
  if (!target) return;
  target.classList.remove(className);
  void target.getBoundingClientRect();
  target.classList.add(className);
  setTimeout(() => target.classList.remove(className), ms);
}

function lightRoute(route, kind, ms = 1600) {
  for (let i = 1; i < route.length; i++) {
    const line = layers?.links.querySelector(`[data-link="${linkKey(route[i - 1], route[i])}"]`);
    if (line) flashClass(line, `is-${kind}`, ms);
  }
}

function tagAt(id, label, kind) {
  const n = nodes.get(id);
  if (!n || !layers) return;
  const g = make("g", { class: `nm-tag is-${kind}`, transform: `translate(${n.x} ${n.y - 34})` }, layers.tags);
  make("rect", { x: -38, y: -12, width: 76, height: 20, rx: 3 }, g);
  text(g, label, { y: 3, "text-anchor": "middle" });
  setTimeout(() => g.remove(), motionOK() ? 2200 : 3200);
}

function burstAt(id, kind) {
  const n = nodes.get(id);
  if (!n || !layers || !motionOK()) return;
  const ring = make("circle", { class: `nm-burst is-${kind}`, cx: n.x, cy: n.y, r: 10 }, layers.pulses);
  ring.animate?.(
    [
      { transform: "scale(1)", opacity: 0.9 },
      { transform: "scale(6)", opacity: 0 },
    ],
    { duration: 700, easing: "ease-out" },
  );
  setTimeout(() => ring.remove(), 720);
}

/**
 * Animate one attack path. `stopAt` is the node id where it was blocked,
 * or null if it got through to the end of the route.
 */
export async function attack(route, { stopAt = null } = {}) {
  if (!svg) return;
  const cut = stopAt ? route.slice(0, route.indexOf(stopAt) + 1 || route.length) : route;
  lightRoute(cut, stopAt ? "blocked" : "breach");
  await sendPacket(cut, { kind: "attack", speed: 0.42 });
  const end = cut.at(-1);
  if (stopAt) {
    burstAt(end, "blocked");
    flashClass(nodeGroup(end), "is-shielding", 1200);
    tagAt(end, "Blocked", "blocked");
  } else {
    burstAt(end, "breach");
    tagAt(end, "Breached", "breach");
  }
}

/** Mark a device as taken over (red) or clean again. */
export function setCompromised(id, on = true) {
  nodeGroup(id)?.classList.toggle("is-compromised", on);
}

export function setIsolated(id, on = true) {
  nodeGroup(id)?.classList.toggle("is-isolated", on);
}

export function setPowered(id, on = true) {
  nodeGroup(id)?.classList.toggle("is-off", !on);
}

export function setMfa(on = true) {
  nodeGroup("vpn")?.classList.toggle("has-mfa", on);
}

/** A ring out from the device that just took a new config. */
export function deployPulse(id) {
  flashClass(nodeGroup(id), "is-deploying", 900);
  burstAt(id, "deploy");
}

export function resetMap() {
  if (!svg) return;
  for (const g of nodes.values()) g.group?.classList.remove("is-compromised", "is-isolated", "is-off", "has-mfa", "is-shielding", "is-deploying");
  layers.packets.replaceChildren();
  layers.tags.replaceChildren();
  layers.pulses.replaceChildren();
  packets = [];
}

/* ---------- Ambient traffic ---------- */

/** Start the green background traffic. `blocked(route)` can veto a route (e.g. an isolated server). */
export function startTraffic(blocked = () => false) {
  stopTraffic();
  if (!motionOK()) return;
  ambientTimer = setInterval(() => {
    if (document.hidden || !ambientRoutes.length) return;
    const route = ambientRoutes[Math.floor(Math.random() * ambientRoutes.length)];
    if (!blocked(route)) sendPacket(Math.random() < 0.5 ? route : [...route].reverse(), { kind: "ok", speed: 0.18 });
  }, 650);
}

export function stopTraffic() {
  clearInterval(ambientTimer);
  ambientTimer = 0;
}

function stopAll() {
  stopTraffic();
  if (raf) cancelAnimationFrame(raf);
  raf = 0;
  packets = [];
}
