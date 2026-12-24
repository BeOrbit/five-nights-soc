/**
 * Scripted play-through of Night 5 (the finale) in jsdom, phone calls included.
 * Not part of `npm test` because it needs jsdom, which the game doesn't:
 *
 *   npm install --no-save jsdom
 *   node test/night5-play.mjs good      # perfect night: expect 2300 XP and no strikes
 *   node test/night5-play.mjs bad       # trusts every email and does nothing: breached early
 *   node test/night5-play.mjs partial   # misses the shell and the mailbox rule: survives with strikes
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

const app = await import(pathToFileURL(`${repo}/public/js/app.js`));
const n5 = await import(pathToFileURL(`${repo}/public/js/night5.js`));
const phone = await import(pathToFileURL(`${repo}/public/js/phone.js`));
const $ = (id) => window.document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, what, ms = 20000) => { const t = Date.now(); while (!fn()) { if (Date.now() - t > ms) throw new Error(`timed out: ${what}`); await sleep(20); } };
const visible = (id) => !$(`screen-${id}`).hidden;
const check = (cond, msg) => { if (!cond) { console.log("FAIL:", msg); process.exitCode = 1; } else console.log("ok:", msg); };
await sleep(200);

const T = n5._test;
const { state } = T;
await until(() => state.data, "night 5 data loaded");

/* Answer whatever is ringing; pick a choice if one is offered. Handles a chained callback too. */
async function handlePhone(choice) {
  if (!($("phone-dialog").open && !$("phone-answer").hidden)) return null;
  const who = $("phone-lcd-name").textContent;
  $("phone-answer").click();
  await until(() => !$("phone-choices").hidden || !$("phone-close").hidden, "call reaches a choice or ends", 90000);
  if (!$("phone-choices").hidden) {
    const btn = [...$("phone-choices").querySelectorAll("button")].find((b) => b.dataset.choice === choice);
    check(Boolean(btn), `call choice ${choice} exists`);
    btn.click();
  }
  for (let i = 0; i < 3 && phone.isOnCall(); i++) {
    await until(() => !$("phone-close").hidden, "call ends", 90000);
    $("phone-close").click();
    await sleep(50);
  }
  return who;
}

// Briefing, then start
n5.openBriefing();
check(visible("n5-briefing"), "briefing screen shows");
check(/minutes/.test($("n5-briefing-body").textContent) && /Three wrong calls/.test($("n5-briefing-body").textContent), "briefing mentions real time and strikes");
$("n5-start-btn").click();
await until(() => $("phone-dialog").open, "phone rings for the brief", 8000);
check(/VANCE/i.test($("phone-lcd-name").textContent), `brief call from Rhea (${$("phone-lcd-name").textContent})`);
await handlePhone();
check(spoken.length >= 8, `brief call spoke ${spoken.length} lines`);
await until(() => state.ticker !== 0, "clock starts");
state.paused = true; // drive the minutes by hand from here
check(visible("incident"), "war room shows");
check($("n5-mail-list").children.length === 2, `two emails waiting at 12 AM (${$("n5-mail-list").children.length})`);
check($("n5-map").querySelectorAll(".nm-node").length === 9, "map has 9 nodes");

const KEY = JSON.parse(readFileSync(`${repo}/test/answer-key-night5.local.json`, "utf8"));
const good = scenario === "good";
const partial = scenario === "partial";
const careful = good || partial;
const log = [];

async function uiAction(selectId, value, action) {
  if (selectId) $(selectId).value = value;
  T.state.paused = true;
  document.querySelector(`#n5-panel-resp [data-action="${action}"]`).click();
  check($("n5-confirm-dialog").open, `confirm dialog opens for ${action} ${value}`);
  $("n5-confirm-ok").click();
  await sleep(30);
}

async function judgeArrived() {
  for (const m of state.data.emails) {
    const rec = state.mail.get(m.id);
    if (!rec || rec.verdict) continue;
    const verdict = careful ? KEY.emails[m.id] : "legitimate";
    if (m.id === "n5-m1") {
      // Through the UI: open it, report it, purge it.
      [...$("n5-mail-list").querySelectorAll("button")].find((b) => b.textContent.includes(m.subject)).click();
      check(/harborpoint-fuel\.co/.test($("n5-email-inspect").textContent), "inspect shows the lookalike sender");
      check(/kestrel-sso\.net/.test($("n5-email-inspect").textContent), "inspect shows where the link really goes");
      $(verdict === "phishing" ? "n5-report" : "n5-trust").click();
      await sleep(30);
      if (careful) {
        check(!$("n5-purge-row").hidden, "purge button shows after reporting");
        $("n5-purge").click();
        $("n5-confirm-ok").click();
        await sleep(30);
      }
    } else await T.judgeMailFor(m.id, verdict);
  }
}

if (careful) {
  // Trace first: the shell and the SIEM.
  for (const c of ["cat ~/CASE-README.txt", "last", "cat /home/tbell/.bash_history", "ls -a /var/tmp", "cat /var/spool/cron/crontabs/tbell"]) if (good || !c.includes("tbell")) T.runCommand(c);
  for (const q of ["source=mail sdomain=harborpoint-fuel.co", "source=proxy user=tbell method=POST site=kestrel-sso.net", "source=mfa user=tbell result=approved src=192.0.2.66", "source=vpn user=tbell src=192.0.2.66 event=connect", "source=audit user=tbell op=New-InboxRule"]) {
    if (partial && q.includes("audit")) continue;
    T.pinFirst(q);
  }
  T.pinFirst("source=mail sdomain=routeplanr-maps.com"); // a wrong pin: -10
  // Then act.
  await uiAction("n5-acct-select", "tbell", "disable");
  await T.doAction("kill", "tbell");
  if (good) await T.doAction("rules", "tbell");
  if (good) {
    $("n5-quar-path").value = "/var/tmp/.kfc/kcrypt";
    await uiAction(null, "/var/tmp/.kfc/kcrypt", "quarantine");
  } else await T.doAction("isolate", "kl-fs-01"); // partial: isolation doesn't stop kcrypt
  await uiAction("n5-dom-select", "harborpoint-fuel.co", "block");
  await T.doAction("block", "kestrel-sso.net");
  T.setFwDraft(["block-66", "web-in", "vpn-in", "block-n4"]);
  T.deployFw();
  // Case file
  const set = (id, v) => { $(`n5cf-${id}`).value = v; $(`n5cf-${id}`).dispatchEvent(new window.Event("input")); };
  set("account", "tbell");
  set("ip", "192.0.2.66");
  set("payload", "/var/tmp/.kfc/kcrypt");
  for (const r of document.querySelectorAll('#n5-cf-fields input[type="radio"]')) if (["n5-m1", "fatigue"].includes(r.value)) r.checked = true;
  for (const c of document.querySelectorAll('#n5-cf-fields input[type="checkbox"]')) if ((good ? ["cron", "inboxrule"] : ["cron", "sshkey"]).includes(c.value)) c.checked = true;
  $("n5-cf-submit-btn").click();
  check($("n5-submit-dialog").open, "filing asks to confirm");
  $("n5-submit-confirm").click();
  check(Boolean(state.filed), "case file is filed and the shift goes on");
}

while (!state.over) {
  await judgeArrived();
  T.advanceMinute();
  const who = await handlePhone(careful ? "callback" : "enable");
  if (who) log.push(`call at ${state.minutes}: ${who}`);
  await sleep(0);
}
await until(() => visible("n5-results"), "results screen", 10000);
await sleep(200);
// The closing call (Rhea) rings on the results screen.
await until(() => $("phone-dialog").open, "closing call rings", 15000);
const closing = await handlePhone();
log.push(`closing call: ${closing}`);
await sleep(200);

console.log(log.join("\n"));
console.log("strikes:", state.strikes.map((s) => `${s.at}: ${s.text}`).join(" || ") || "none");
console.log("waves:", [...state.waves].map(([id, r]) => `${id}:${r.blocked ? "stopped" : "THROUGH"}`).join(" "));
console.log("XP", state.finalXp, "rank", $("n5-results-rank").textContent, "|", $("n5-results-title").textContent);
console.log([...$("n5-results-stats").children].map((n) => n.textContent).join(" | "));
check($("n5-wave-review").children.length > 0 && $("n5-mail-review").children.length > 0 && $("n5-case-review").children.length === 6, "reviews render");
check($("n5-timeline").children.length === state.data.debrief.timeline.length, "timeline renders");
if (good) {
  check(state.strikes.length === 0, "a perfect night has no strikes");
  check(state.finalXp === 2290, `perfect night scores 2290 (2300 max, one wrong pin) — got ${state.finalXp}`);
  check(/VANCE/.test(closing ?? ""), "Rhea's last call rings at the end");
} else if (partial) {
  check(state.breachedAt === null, "partial play survives to 6 AM");
  check(state.strikes.length === 2, `partial play takes two strikes (${state.strikes.length})`);
} else {
  check(state.breachedAt !== null && state.breachedAt < 120, `careless play is breached early (at minute ${state.breachedAt})`);
  check(/Breached/.test($("n5-results-title").textContent), "results say breached");
}
check(errors.length === 0, `no page errors ${errors.length ? JSON.stringify(errors) : ""}`);
console.log("voicemail count:", $("vm-count").textContent, "| scheduler:", $("sched-status").textContent);
process.exit();
