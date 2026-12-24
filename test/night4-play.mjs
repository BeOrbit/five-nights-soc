/**
 * Scripted play-through of Night 4 in jsdom, phone calls included.
 * Not part of `npm test` because it needs jsdom, which the game doesn't:
 *
 *   npm install --no-save jsdom
 *   node test/night4-play.mjs good      # perfect night, expect 1000 XP
 *   node test/night4-play.mjs bad       # approves everything, falls for the call
 *   node test/night4-play.mjs welcome   # first-time welcome call, voice off, then Voicemail
 *
 * Browser speech, sound and dialogs are stubbed, so this checks the game's
 * logic and wiring, not how the voice sounds.
 */
import { JSDOM } from "jsdom";
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

const repo = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");
const scenario = process.argv[2] ?? "good";
const html = readFileSync(`${repo}/public/index.html`, "utf8");
const errors = [];
const dom = new JSDOM(html, { url: "https://soc.example/", pretendToBeVisual: true });
const { window } = dom;
window.addEventListener("error", (e) => errors.push(String(e.error ?? e.message)));

// Browser APIs jsdom lacks
const D = window.HTMLDialogElement.prototype;
D.showModal = function () { this.open = true; };
D.show = function () { this.open = true; };
D.close = function (v) { if (!this.open) return; this.open = false; this.returnValue = v ?? ""; setTimeout(() => this.dispatchEvent(new window.Event("close")), 0); }; // queued, like a browser
window.Element.prototype.animate = function () { const a = { finished: Promise.resolve(), cancel() {}, onfinish: null }; setTimeout(() => a.onfinish?.(), 5); return a; };
window.Element.prototype.scrollIntoView = function () {};
window.HTMLCanvasElement.prototype.getContext = function () { return new Proxy({ getImageData: () => ({ data: new Uint8ClampedArray(4) }), createImageData: () => ({ data: new Uint8ClampedArray(4) }) }, { get: (t, k) => (k in t ? t[k] : () => {}), set: (t, k, v) => ((t[k] = v), true) }); };
window.scrollTo = () => {};
window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
const spoken = [];
class Utt { constructor(text) { this.text = text; } }
window.SpeechSynthesisUtterance = Utt;
window.speechSynthesis = {
  speaking: false,
  getVoices: () => [{ name: "Test Voice", lang: "en-US", localService: true }],
  speak(u) { spoken.push(u.text); setTimeout(() => u.onstart?.(), 1); setTimeout(() => u.onend?.(), 5); },
  cancel() {}, pause() {}, resume() {},
  addEventListener() {}, removeEventListener() {},
};
window.AudioContext = undefined;

for (const k of ["window", "document", "localStorage", "sessionStorage", "navigator", "HTMLElement", "HTMLDialogElement", "Element", "Node", "Event", "KeyboardEvent", "PointerEvent", "MouseEvent", "CustomEvent", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "SpeechSynthesisUtterance", "matchMedia", "location", "SVGElement", "DocumentFragment"]) {
  try { Object.defineProperty(globalThis, k, { value: window[k], configurable: true, writable: true }); } catch {}
}
globalThis.fetch = async (url) => {
  const p = new URL(url, "https://soc.example/").pathname;
  const text = readFileSync(`${repo}/public${p}`, "utf8");
  return { ok: true, status: 200, json: async () => JSON.parse(text), text: async () => text };
};
if (!globalThis.PointerEvent) globalThis.PointerEvent = window.MouseEvent;

if (scenario === "welcome") window.localStorage.setItem("fns.settings.v1", JSON.stringify({ voice: false, reduceMotion: true }));
const app = await import(pathToFileURL(`${repo}/public/js/app.js`));
const n4 = await import(pathToFileURL(`${repo}/public/js/night4.js`));
const phone = await import(pathToFileURL(`${repo}/public/js/phone.js`));
const $ = (id) => window.document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, what, ms = 20000) => { const t = Date.now(); while (!fn()) { if (Date.now() - t > ms) throw new Error(`timed out: ${what}`); await sleep(20); } };
const visible = (id) => !$(`screen-${id}`).hidden;
await sleep(200);

if (scenario === "welcome") {
  const calls = await import(pathToFileURL(`${repo}/public/js/calls.js`));
  await sleep(300);
  const p = calls.ringFirstTime("welcome");
  await until(() => $("phone-dialog").open, "welcome rings");
  console.log("caller:", $("phone-title").textContent, "|", $("phone-role").textContent);
  $("phone-answer").click();
  const t0 = Date.now();
  await until(() => !$("phone-close").hidden, "welcome ends", 120000);
  console.log("lines:", $("phone-transcript").children.length, "spoken with voice off:", spoken.length, "secs:", ((Date.now() - t0) / 1000).toFixed(1));
  console.log("first line:", $("phone-transcript").children[0].textContent);
  $("phone-close").click();
  await p;
  const again = calls.ringFirstTime("welcome");
  await sleep(200);
  console.log("rings a second time:", $("phone-dialog").open);
  $("icon-voicemail").click?.();
  await sleep(50);
  console.log("voicemail open:", $("voicemail-dialog").open, "items:", $("vm-list").children.length, "badge:", $("vm-count").textContent);
  $("vm-list").querySelector("button")?.click();
  await sleep(50);
  console.log("replay kicker:", $("phone-kicker").textContent, "| button:", $("phone-answer").textContent);
  console.log("errors:", errors.length ? errors : "none");
  process.exit();
}
const { state } = n4._test;
await until(() => state.data, "night 4 data loaded");
const check = (cond, msg) => { if (!cond) { console.log("FAIL:", msg); process.exitCode = 1; } else console.log("ok:", msg); };

// Open the briefing and start the shift
n4.openBriefing();
check(visible("n4-briefing") || !$("n4-briefing").hidden, "briefing screen shows");
check(/minutes/.test($("n4-briefing-body")?.textContent ?? document.body.textContent), "briefing mentions real minutes");
$("n4-start-btn").click();
await until(() => $("phone-dialog").open, "phone rings for the brief", 8000);
check($("phone-set").classList.contains("is-ringing"), "phone is ringing");
check(/VANCE/i.test($("phone-lcd-name").textContent), `LCD shows caller (${$("phone-lcd-name").textContent})`);
$("phone-answer").click();
await until(() => !$("phone-close").hidden, "brief call ends", 60000);
check(/hung up/.test($("phone-status").textContent), `status after call: ${$("phone-status").textContent}`);
check($("phone-transcript").children.length >= 5, `transcript has ${$("phone-transcript").children.length} lines`);
$("phone-close").click();
check(spoken.length >= 5, `brief call spoke ${spoken.length} lines`);
await until(() => state.running, "clock starts");
state.paused = true; // drive minutes by hand from here

const good = scenario === "good";
const say = [];
async function minute() {
  n4._test.advanceMinute();
  // answer the phone when it rings
  if ($("phone-dialog").open && !$("phone-answer").hidden) {
    say.push(`call at ${state.minutes}: ${$("phone-lcd-name").textContent}`);
    $("phone-answer").click();
    await until(() => !$("phone-choices").hidden || !$("phone-close").hidden, "call reaches a choice or ends", 60000);
    if (!$("phone-choices").hidden) {
      const want = good ? "callback" : "add";
      const btn = [...$("phone-choices").querySelectorAll("button")].find((b) => b.dataset.choice === want);
      check(Boolean(btn), `vish choice button ${want} exists`);
      btn.click();
    }
    // close this call; an outgoing callback may follow and auto-connect
    for (let i = 0; i < 3 && phone.isOnCall(); i++) {
      await until(() => !$("phone-close").hidden, "call ends", 90000);
      say.push(`  ended: ${$("phone-status").textContent} (${$("phone-title").textContent})`);
      $("phone-close").click();
      await sleep(50);
    }
  }
}

if (good) {
  n4._test.setBoard("fw", ["web-in", "vpn-ssh", "srv-dns", "srv-proxy", "srv-backup", "srv-deny", "ns1-out", "px-out"]);
  n4._test.deploy("fw");
  n4._test.setBoard("dns", ["log", "sinkhole", "srv-allow", "fwd-all"]);
  n4._test.deploy("dns");
}
while (!state.over) {
  await minute();
  for (const r of state.data.requests) {
    const rec = state.requests.get(r.id);
    if (rec && !rec.verdict) {
      const verdict = good ? { "cr-backup": "approve", "cr-noor": "deny", "cr-jordan": "deny", "cr-rhea": "approve" }[r.id] : "approve";
      await n4._test.decideRequestFor(r.id, verdict);
    }
  }
  if (state.minutes === state.config.runbookOpensAt && good) {
    n4._test.setBoard("rb", ["rb-isolate", "rb-image", "rb-remove", "rb-rebuild", "rb-mfa"]);
    n4._test.runRunbook();
  }
}
await sleep(300);
console.log(say.join("\n"));
console.log("attempts:", [...state.attempts].map(([id, r]) => `${id}:${r.spread ? "SPREAD" : "stopped"}`).join(" "));
console.log("XP", state.xp, "rank", $("n4-results-rank").textContent, "title", $("n4-results-title").textContent);
console.log([...$("n4-results-stats").children].map((n) => n.textContent).join(" | "));
check(visible("n4-results"), "results screen shows");
check($("n4-attack-review").children.length > 0 && $("n4-request-review").children.length > 0, "reviews render");
check($("n4-log").children.length > 10, `activity log has ${$("n4-log").children.length} lines`);
check($("n4-map").querySelectorAll(".nm-node").length === 9, "map has 9 nodes");
if (good) check(state.xp > 0 && [...state.attempts.values()].every((r) => !r.spread), "good play stops every attempt");
else check([...state.attempts.values()].some((r) => r.spread), "bad play lets attacks spread");
console.log("errors:", errors.length ? errors : "none");
console.log("voicemail count:", $("vm-count").textContent);
process.exit();
