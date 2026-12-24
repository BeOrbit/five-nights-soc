/**
 * Screen effects: the old CRT monitor the game runs on.
 *
 *   burst()      a short hit of TV static, used when the screen changes
 *   glitch()     a heavier burst with a picture tear, for alerts and bad news
 *   boot()       the monitor powering on, then the workstation's POST text
 *   card()       a full-screen title card (night intro, 6:00 AM)
 *   page()       a pager message in the corner of the screen
 *   activity()   blinks the monitor's LED, like drive activity
 *
 * The static is drawn on a small <canvas> and scaled up, so it costs almost
 * nothing to draw. Nothing here uses inline styles or markup: the canvas is
 * painted with ImageData, positions come from style.css, and every piece of
 * text goes in with textContent (CSP style-src 'self' stays strict).
 *
 * Motion: when reduce motion is on (the setting or the OS), no static,
 * flicker, or tear plays at all. Cards and pager messages still appear, but
 * without animation, and cards wait for a key or click instead of timing out.
 */

import { motionOK } from "./settings.js";
import { play } from "./sound.js";

const $ = (id) => document.getElementById(id);

let canvas = null;
let ctx = null;
let image = null;
let frame = 0;
let burstEnd = 0;
let burstStart = 0;
let burstPeak = 0;
let ambientTimer = null;

/* ---------- Static ---------- */

function setupCanvas() {
  canvas = $("fx-static");
  if (!canvas || !canvas.getContext) return;
  ctx = canvas.getContext("2d");
  if (!ctx) return;
  // Low resolution on purpose: scaled up with pixelated rendering, it reads as TV snow.
  canvas.width = 160;
  canvas.height = 100;
  image = ctx.createImageData(canvas.width, canvas.height);
}

/** Fill the canvas with one frame of snow, plus a darker rolling band. */
function drawNoise(t) {
  const { data, width, height } = image;
  const band = Math.floor(((t / 9) % (height + 30)) - 15);
  for (let y = 0; y < height; y++) {
    const inBand = y >= band && y < band + 12;
    for (let x = 0; x < width; x++) {
      let v = (Math.random() * 255) | 0;
      if (inBand) v = v * 0.45 + 30;
      const i = (y * width + x) * 4;
      data[i] = v;
      data[i + 1] = v;
      data[i + 2] = v * 0.94; // a hair warm, like an old tube
      data[i + 3] = 255;
    }
  }
  ctx.putImageData(image, 0, 0);
}

function tick(now) {
  if (!ctx || now >= burstEnd) {
    canvas?.classList.remove("is-on");
    if (canvas) canvas.style.opacity = "";
    frame = 0;
    return;
  }
  // Opacity eases out over the burst; the snow itself redraws every frame.
  const progress = (now - burstStart) / (burstEnd - burstStart);
  const opacity = burstPeak * (1 - progress) ** 1.6;
  canvas.style.opacity = String(Math.max(0, opacity));
  drawNoise(now);
  frame = requestAnimationFrame(tick);
}

function runStatic(ms, peak) {
  if (!motionOK() || !ctx) return false;
  const now = performance.now();
  // A new burst never cuts an existing one short.
  burstStart = now;
  burstEnd = Math.max(burstEnd, now + ms);
  burstPeak = Math.max(peak, now < burstEnd ? burstPeak : 0);
  canvas.classList.add("is-on");
  if (!frame) frame = requestAnimationFrame(tick);
  return true;
}

/** A quick hit of static, like changing the channel. */
export function burst({ ms = 320, peak = 0.85, sound = true } = {}) {
  if (runStatic(ms, peak) && sound) play("static");
}

/** Heavier static plus a picture tear. For alerts and other interruptions. */
export function glitch({ ms = 620 } = {}) {
  if (!runStatic(ms, 0.95)) return;
  play("staticLong");
  const glass = $("glass");
  glass.classList.remove("is-tearing");
  void glass.offsetWidth; // restart the animation
  glass.classList.add("is-tearing");
  setTimeout(() => glass.classList.remove("is-tearing"), ms);
}

/**
 * Faint, rare flicker while a shift is running, so the room never feels
 * quite settled. Off with reduce motion. Call stopAmbient() between shifts.
 */
export function startAmbient() {
  stopAmbient();
  const next = () => {
    ambientTimer = setTimeout(() => {
      runStatic(140 + Math.random() * 120, 0.12 + Math.random() * 0.1);
      next();
    }, 45000 + Math.random() * 75000);
  };
  next();
}

export function stopAmbient() {
  clearTimeout(ambientTimer);
  ambientTimer = null;
}

/** Blink the monitor's power LED, like drive activity. */
export function activity() {
  const led = $("monitor-led");
  if (!led || !motionOK()) return;
  led.classList.remove("is-busy");
  void led.offsetWidth;
  led.classList.add("is-busy");
}

/* ---------- Title cards ---------- */

let cardResolve = null;
let cardTimer = null;

function closeCard() {
  const card = $("fx-card");
  if (card.hidden) return;
  clearTimeout(cardTimer);
  card.hidden = true;
  card.classList.remove("is-playing");
  document.removeEventListener("keydown", onCardKey, true);
  burst({ ms: 220, peak: 0.6, sound: false });
  const resolve = cardResolve;
  cardResolve = null;
  resolve?.();
}

function onCardKey(event) {
  if (event.key === "Tab") return;
  event.preventDefault();
  event.stopPropagation();
  closeCard();
}

/**
 * Show a full-screen card over the screen, like a security camera feed or a
 * VHS tape: a corner stamp, a big line, and a smaller line under it.
 * Resolves when it closes (after `ms`, or on any key or click).
 */
export function card({ stamp = "", title = "", sub = "", ms = 2600, tone = "" } = {}) {
  const node = $("fx-card");
  if (!node) return Promise.resolve();
  if (!node.hidden) closeCard();
  $("fx-card-stamp").textContent = stamp;
  $("fx-card-title").textContent = title;
  $("fx-card-sub").textContent = sub;
  node.dataset.tone = tone;
  node.hidden = false;
  if (motionOK()) {
    node.classList.add("is-playing");
    glitch({ ms: 500 });
  }
  document.addEventListener("keydown", onCardKey, true);
  // With reduce motion the card waits for the player, so nothing changes on its own.
  if (motionOK()) cardTimer = setTimeout(closeCard, ms);
  return new Promise((resolve) => {
    cardResolve = resolve;
  });
}

/** The card that opens every shift, styled like a camera feed's overlay. */
export function nightIntro({ night, title, shiftDate, startLabel = "12:00 AM" }) {
  return card({
    stamp: `REC  CH-0${night}  SOC-WS-07  ${shiftDate}  00:00:00`,
    title: `Night ${night}`,
    sub: `${title}  \u00b7  ${startLabel}`,
    ms: 2400,
  });
}

/** The card that ends every shift. */
export function shiftOver({ night, shiftDate }) {
  return card({
    stamp: `REC  CH-0${night}  SOC-WS-07  ${shiftDate}  06:00:00`,
    title: "6:00 AM",
    sub: "Day crew on site. Your shift is over.",
    ms: 2600,
    tone: "dawn",
  });
}

/* ---------- Pager ---------- */

/**
 * A pager message in the top corner of the screen. It stays until the
 * player dismisses it or a newer one replaces it, and it's read out once
 * by screen readers (the pager is a polite live region).
 */
export function page({ from, time, text }) {
  const pager = $("pager");
  if (!pager) return;
  $("pager-from").textContent = from;
  $("pager-time").textContent = time;
  $("pager-text").textContent = text;
  $("pager-live").textContent = `Page from ${from} at ${time}: ${text}`;
  pager.hidden = false;
  pager.classList.remove("is-new");
  void pager.offsetWidth;
  pager.classList.add("is-new");
  glitch({ ms: 380 });
  play("pager");
}

export function clearPager() {
  const pager = $("pager");
  if (pager) pager.hidden = true;
}

/* ---------- Power on ---------- */

const POST_LINES = [
  "KESTREL SYSTEMS BIOS v2.41  (C) 2004 Kestrel Logistics IT",
  "SOC-WS-07  Asset tag KL-00714",
  "",
  "CPU: 2.80 GHz  .....................................  OK",
  "Memory test: 1048576K  .............................  OK",
  "Primary disk: KL-IMG-SOC-2026.11  ..................  OK",
  "Network: KESTREL domain controller found  ..........  OK",
  "",
  "Starting SOC Console 4.2 ...",
];

/**
 * Play the monitor powering on and the workstation's POST screen, then
 * resolve. Any key or click skips it. Plays once per browser tab; skipped
 * entirely with reduce motion.
 */
export function boot() {
  const node = $("boot");
  let seen = false;
  try {
    seen = sessionStorage.getItem("fns.booted") === "1";
    sessionStorage.setItem("fns.booted", "1");
  } catch {
    // Storage blocked: just play it.
  }
  if (!node || seen || !motionOK()) {
    node?.remove();
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    const out = $("boot-text");
    const timers = [];
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      timers.forEach(clearTimeout);
      document.removeEventListener("keydown", finish, true);
      node.removeEventListener("pointerdown", finish);
      burst({ ms: 380, sound: false });
      node.remove();
      resolve();
    };
    document.addEventListener("keydown", finish, true);
    node.addEventListener("pointerdown", finish);

    node.classList.add("is-on");
    POST_LINES.forEach((line, i) => {
      timers.push(
        setTimeout(() => {
          const row = document.createElement("div");
          row.textContent = line || " ";
          out.append(row);
          activity();
        }, 650 + i * 150),
      );
    });
    timers.push(setTimeout(finish, 650 + POST_LINES.length * 150 + 700));
  });
}

/* ---------- Setup ---------- */

export function initFx() {
  setupCanvas();
  $("pager-dismiss")?.addEventListener("click", clearPager);
  $("fx-card")?.addEventListener("click", closeCard);
}
