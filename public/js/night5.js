/**
 * Night 5: Full Incident. The finale.
 *
 * Driven by data/night5.json. Everything from Nights 1 to 4 at once, on one
 * real-time clock:
 *   Mail       forwarded emails arrive all night; Report or Trust each one.
 *   Terminal   a read-only shell on kl-fs-01 (Night 2's shell, new host).
 *   SIEM       mail, proxy, VPN, MFA and mailbox logs (Night 3's search),
 *              only up to the current minute.
 *   Response   immediate actions (incident/engine.js) and kl-fw-01's edge
 *              policy (Night 4's board and rule engine).
 *   Case file  trace it back to the first email; graded at 6 AM.
 *
 * Wrong calls are strikes: a wrong email verdict, a response action that
 * hurts the business, falling for the phone call, or an attack wave that
 * gets through. config.maxStrikes strikes is a breach and ends the night.
 *
 * The clock only stops for phone calls, dialogs, the pause button, or a
 * hidden tab.
 *
 * Security note: every string reaches the page through textContent.
 */

import { getNightBest, saveNightResult } from "./storage.js";
import { play } from "./sound.js";
import { $, el, tag, formatClock, plural, signed } from "./ui.js";
import { setPauseCover } from "./pausecover.js";
import { sha256Hex, gradeCaseFile, caseFileXp } from "./answers.js";
import { rankFor } from "./ranks.js";
import { showScreen, isScreenVisible } from "./screens.js";
import { nightIntro, shiftOver, card, page, clearPager, glitch } from "./fx.js";
import { motionOK } from "./settings.js";
import { placeCall, isOnCall } from "./phone.js";
import { registerCall, noteHeard } from "./calls.js";
import { createShell, matchClues } from "./terminal/shell.js";
import { createTerminal } from "./terminal/terminal.js";
import { buildLogs, parseQuery, runQuery, cluesForEvent, isoMs, QueryError } from "./loghunt/logs.js";
import { createCaseFile } from "./casefile.js";
import { renderReview, renderTimeline } from "./report.js";
import { createBoard } from "./lockdown/board.js";
import * as map from "./lockdown/netmap.js";
import { checkFirewallFlows, ruleText } from "./lockdown/policy.js";
import { actionKey, gradeAction, rightGroupFor, waveOutcome, brokenServices, firewallContains, maxPossibleXp, breached } from "./incident/engine.js";

const NIGHT = 5;
const DATA_URL = "data/night5.json";
const SPEEDS = [1, 2, 4];
const TABS = ["mail", "term", "siem", "resp", "case", "log"];
const HOST_NODES = { "kl-fs-01": "fs", "kl-mx-01": "mx", "kl-bkp-01": "bkp" };

let exitToMenu = () => {};
let terminal = null;
let caseFile = null;
let fwBoard = null;
let logs = null;
let shiftStartMs = 0;
let pendingAction = null;
let searchHistory = [];
let searchIndex = null;

const state = {
  data: null,
  config: null,
  fwCards: new Map(),
  minutes: 0,
  acc: 0,
  last: 0,
  ticker: 0,
  paused: false,
  speed: 1,
  over: false,
  breachedAt: null,
  strikes: [], // { at, text }
  mail: new Map(), // id -> { arrivedAt, verdict, right, purged }
  openMail: null,
  done: new Set(), // hashes of actions in place
  actions: [], // { at, label, grade, xp, text }
  isolatedHosts: new Set(),
  rightEarned: new Set(), // right-action groups already paid
  fwRight: false,
  fw: { draft: [], live: [] },
  waves: new Map(), // id -> { at, blocked, why }
  scheduled: [], // conditional waves: { id, at }
  call: null,
  callStarted: false,
  complaints: new Map(),
  compromised: new Set(),
  found: new Map(), // clue id -> clock text
  pins: [], // { id, clues, fresh }
  shell: null,
  filed: null, // { at, responses }
  warned: new Set(),
  paged: new Set(),
  xp: { mail: 0, waves: 0, call: 0, actions: 0, evidence: 0 },
};

/* ---------- Derived values ---------- */

const shiftMinutes = () => (state.config.shiftEndHour - state.config.shiftStartHour) * 60;
const minutesLeft = () => Math.max(0, shiftMinutes() - state.minutes);
const clock = (m = state.minutes) => formatClock(state.config.shiftStartHour * 60 + m);
const realMinutes = () => Math.round((shiftMinutes() * state.config.msPerGameMinute) / 60000);
const scheduledWaves = () => state.data.waves.filter((w) => !w.conditional);
const liveRules = () => state.fw.live.map((id) => state.fwCards.get(id));
const allClues = () => [...state.data.terminal.clues, ...state.data.logClues];
const liveXp = () => Object.values(state.xp).reduce((a, b) => a + b, 0);
const userName = (id) => state.data.directory.users.find((u) => u.id === id)?.name ?? id;

/* ---------- HUD ---------- */

function updateHud({ bump = false } = {}) {
  const max = state.config.maxStrikes;
  const xpNode = $("hud-xp");
  const xp = state.over ? state.finalXp ?? liveXp() : liveXp();
  $("hud-clock").textContent = clock();
  $("hud-progress-text").textContent = `${state.strikes.length} of ${max} strikes`;
  const bar = $("hud-progress");
  bar.setAttribute("aria-label", "Shift time used");
  bar.setAttribute("aria-valuemax", String(shiftMinutes()));
  bar.setAttribute("aria-valuenow", String(state.minutes));
  $("hud-progress-fill").style.width = `${(state.minutes / shiftMinutes()) * 100}%`;
  xpNode.textContent = String(xp);
  $("hud-rank").textContent = rankFor(xp, maxPossibleXp(state.data), state.config.ranks);
  if (bump) {
    xpNode.classList.remove("xp-bump");
    void xpNode.offsetWidth;
    xpNode.classList.add("xp-bump");
  }
  $("n5-clock").textContent = clock();
  const seen = [...state.waves.keys()].filter((id) => !state.data.waves.find((w) => w.id === id)?.conditional).length;
  const left = scheduledWaves().length - seen;
  $("n5-left").textContent = state.over ? (state.breachedAt !== null ? `Breached at ${clock(state.breachedAt)}` : "Shift over") : `${plural(minutesLeft(), "minute")} left · ${plural(left, "attack")} still to come`;
  renderStrikes();
  updateClockState();
}

function renderStrikes() {
  const max = state.config.maxStrikes;
  const lamps = [...$("n5-strikes").querySelectorAll(".n5-lamp")];
  lamps.forEach((lamp, i) => lamp.classList.toggle("is-lit", i < state.strikes.length));
  $("n5-strikes").setAttribute("aria-label", `Strikes: ${state.strikes.length} of ${max}`);
}

function updateClockState() {
  const label = state.over ? "Stopped" : isOnCall() ? "On a call" : state.paused ? "Paused" : document.hidden ? "Paused (tab hidden)" : "Running";
  $("n5-run-state").textContent = label;
  $("n5-run-state").className = `n4-run tag tag-${label === "Running" ? "ok" : "amber"}`;
  $("n5-pause").textContent = state.paused ? "Resume" : "Pause";
  $("n5-pause").setAttribute("aria-pressed", String(state.paused));
  $("n5-speed").textContent = `Speed ${state.speed}x`;
  setPauseCover($("screen-incident").querySelector(".window-body"), state.paused && !state.over);
}

function say(text) {
  $("n5-live").textContent = text;
}

/* ---------- Activity log and banner ---------- */

function log(text, kind = "info") {
  const item = el("li", { className: `n4-log-item is-${kind}` }, [el("span", { className: "mono dim", text: `${clock()} ` }), text]);
  $("n5-log").prepend(item);
  $("n5-log-empty").hidden = true;
  $("n5-tab-log-count").textContent = String($("n5-log").children.length);
}

function banner(title, text, kind) {
  const node = $("n5-alert");
  $("n5-alert-title").textContent = title;
  $("n5-alert-text").textContent = text;
  node.className = `n4-alert is-${kind}`;
  node.hidden = false;
  if (motionOK()) {
    node.classList.remove("is-new");
    void node.offsetWidth;
    node.classList.add("is-new");
  }
}

/* ---------- Strikes ---------- */

function strike(text) {
  if (state.over) return;
  state.strikes.push({ at: state.minutes, text });
  play("breach");
  glitch({ ms: 700 });
  log(`Strike ${state.strikes.length} of ${state.config.maxStrikes}: ${text}`, "breach");
  say(`Strike ${state.strikes.length} of ${state.config.maxStrikes}. ${text}`);
  updateHud();
  if (breached(state.strikes.length, state.config.maxStrikes)) breach();
}

/* ---------- The clock ---------- */

function startClock() {
  stopClock();
  state.last = performance.now();
  state.acc = 0;
  state.ticker = setInterval(tick, 100);
  map.startTraffic((route) => route.includes("fs") && state.isolatedHosts.has("kl-fs-01"));
  updateClockState();
}

function stopClock() {
  clearInterval(state.ticker);
  state.ticker = 0;
  map.stopTraffic();
}

function clockHeld() {
  return state.paused || isOnCall() || document.hidden || ["n5-help-dialog", "n5-confirm-dialog", "n5-submit-dialog"].some((id) => $(id).open);
}

function tick() {
  if (!isScreenVisible("incident") || state.over) {
    stopClock();
    return;
  }
  const now = performance.now();
  const elapsed = now - state.last;
  state.last = now;
  if (clockHeld()) {
    updateClockState();
    return;
  }
  state.acc += elapsed * state.speed;
  const per = state.config.msPerGameMinute;
  while (state.acc >= per && !state.over && !clockHeld()) {
    state.acc -= per;
    advanceMinute();
  }
}

/** One game minute passes. */
function advanceMinute() {
  state.minutes += 1;
  deliverMail();
  pagerBeats();
  complaintsDue();
  fireWaves();
  callDue();
  clockWarnings();
  if (!state.over) updateHud();
  if (!state.over && minutesLeft() === 0) endShift();
}

function clockWarnings() {
  for (const threshold of state.config.clockWarningsMinutesLeft) {
    if (minutesLeft() === threshold && !state.warned.has(threshold)) {
      state.warned.add(threshold);
      log(`${plural(threshold, "minute")} until the day crew takes over.`, "warn");
    }
  }
}

function pagerBeats() {
  for (const beat of state.data.pager ?? []) {
    if (beat.at === state.minutes && !state.paged.has(beat.at)) {
      state.paged.add(beat.at);
      page({ from: beat.from, time: clock(beat.at), text: beat.text });
    }
  }
}

/* ---------- Mail ---------- */

function deliverMail({ quiet = false } = {}) {
  let fresh = 0;
  for (const m of state.data.emails) {
    if (m.at > state.minutes || state.mail.has(m.id)) continue;
    state.mail.set(m.id, { arrivedAt: state.minutes, verdict: null, right: null, purged: false });
    fresh += 1;
    if (!quiet) {
      page({ from: (m.forwardedBy || m.from.name).replace(/\s*\(.*\)$/, ""), time: clock(), text: `New in the queue: ${m.subject}` });
      log(`Mail: "${m.subject}" is in the queue.`, "info");
    }
  }
  if (fresh) renderMailList();
}

function mailStatus(rec) {
  if (!rec.verdict) return tag("Open", "amber");
  const verdict = rec.verdict === "phishing" ? "Reported" : "Trusted";
  return tag(`${verdict}${rec.purged ? " and purged" : ""} · ${rec.right ? "Right" : "Wrong"}`, rec.right ? "ok" : "fail");
}

function renderMailList() {
  const items = state.data.emails
    .filter((m) => state.mail.has(m.id))
    .map((m) => {
      const rec = state.mail.get(m.id);
      const button = el("button", { className: `n5-mail-item${state.openMail === m.id ? " is-active" : ""}${rec.verdict ? "" : " is-open"}`, attrs: { type: "button", "aria-current": String(state.openMail === m.id) } }, [
        el("span", { className: "n5-mail-from", text: m.from.name }),
        el("span", { className: "n5-mail-subject", text: m.subject }),
        el("span", { className: "n5-mail-meta" }, [mailStatus(rec), el("span", { className: "mono dim small", text: ` ${m.received}` })]),
      ]);
      button.addEventListener("click", () => openMail(m.id));
      return el("li", {}, [button]);
    });
  $("n5-mail-list").replaceChildren(...items);
  const open = [...state.mail.values()].filter((r) => !r.verdict).length;
  $("n5-tab-mail-count").textContent = open ? `${open} new` : String(state.mail.size);
  $("n5-tab-mail").classList.toggle("has-new", open > 0);
}

function inspectBlock(m) {
  const rows = [el("li", {}, [el("strong", { text: "Sender's real address: " }), el("span", { className: "mono", text: m.from.address })])];
  if (m.replyTo) rows.push(el("li", {}, [el("strong", { text: "Replies go to: " }), el("span", { className: "mono", text: m.replyTo })]));
  for (const link of m.links ?? []) {
    rows.push(el("li", {}, [el("strong", { text: `Link "${link.text}" goes to: ` }), el("span", { className: "mono", text: link.href })]));
  }
  if (m.linkNote) rows.push(el("li", { className: "dim", text: m.linkNote }));
  for (const a of m.attachments ?? []) {
    rows.push(el("li", {}, [el("strong", { text: `Attachment "${a.displayName}": ` }), el("span", { className: "mono", text: `${a.fileName}` }), el("span", { text: ` (${a.fileType}, ${a.size})` })]));
  }
  if (!m.links?.length && !m.attachments?.length) rows.push(el("li", { className: "dim", text: "No links or attachments." }));
  return [el("h3", { className: "n5-inspect-head", text: "Inspected" }), el("ul", { className: "n5-inspect-list" }, rows)];
}

function openMail(id) {
  const m = state.data.emails.find((x) => x.id === id);
  const rec = state.mail.get(id);
  if (!m || !rec) return;
  state.openMail = id;
  $("n5-mail-empty").hidden = true;
  $("n5-email").hidden = false;
  const fwd = $("n5-email-fwd");
  fwd.hidden = !m.forwardedBy;
  fwd.replaceChildren(...(m.forwardedBy ? [el("strong", { text: `Forwarded by ${m.forwardedBy}` }), m.forwardNote ? el("span", { text: `: ${m.forwardNote}` }) : ""] : []));
  $("n5-email-subject").textContent = m.subject;
  $("n5-email-from-name").textContent = m.from.name;
  $("n5-email-from-addr").textContent = `<${m.from.address}>`;
  $("n5-email-reply-dt").hidden = !m.replyTo;
  $("n5-email-reply").hidden = !m.replyTo;
  $("n5-email-reply").textContent = m.replyTo ?? "";
  $("n5-email-to").textContent = m.to;
  $("n5-email-received").textContent = m.received;
  $("n5-email-body").replaceChildren(...m.body.map((text) => el("p", { text })));
  $("n5-email-inspect").replaceChildren(...inspectBlock(m));
  $("n5-email-thread").hidden = !m.quoted?.length;
  $("n5-email-thread-list").replaceChildren(
    ...(m.quoted ?? []).map((q) => el("li", { className: "req-quoted" }, [el("p", { className: "mono dim small", text: `${q.from} · ${q.received}` }), ...q.body.map((text) => el("p", { text }))])),
  );
  renderMailVerdict(m, rec);
  renderMailList();
}

function renderMailVerdict(m, rec) {
  $("n5-email-actions").hidden = Boolean(rec.verdict) || state.over;
  const fb = $("n5-email-feedback");
  fb.hidden = !rec.verdict;
  if (rec.verdict) {
    fb.className = `feedback n5-feedback ${rec.right ? "is-correct" : "is-wrong"}`;
    const truth = (rec.verdict === "phishing") === rec.right ? "Phishing" : "Legitimate";
    fb.replaceChildren(
      el("h2", {}, [rec.right ? "Right call." : "Wrong call.", " ", tag(truth, truth === "Phishing" ? "fail" : "ok")]),
      el("p", { text: m.explanation }),
    );
    if (rec.purged) fb.append(el("p", { className: "dim small", text: "Purged from every mailbox." }));
  }
  const canPurge = rec.verdict === "phishing" && !rec.purged && !state.over;
  $("n5-purge-row").hidden = !canPurge;
}

async function judgeMail(verdict) {
  const id = state.openMail;
  const m = state.data.emails.find((x) => x.id === id);
  const rec = state.mail.get(id);
  if (!m || !rec || rec.verdict || state.over) return;
  rec.verdict = verdict;
  rec.decidedAt = state.minutes;
  rec.right = (await sha256Hex(`${id}|${verdict}`)) === m.verdictHash;
  const { xp } = state.config;
  state.xp.mail += rec.right ? xp.emailRight : xp.emailWrong;
  play(rec.right ? "correct" : "wrong");
  log(`You ${verdict === "phishing" ? "reported" : "trusted"} "${m.subject}": ${rec.right ? "right call" : "wrong call"}.`, rec.right ? "blocked" : "breach");
  say(rec.right ? "Right call." : "Wrong call.");
  renderMailVerdict(m, rec);
  renderMailList();
  updateHud({ bump: true });
  if (!rec.right) strike(`Wrong call on the email "${m.subject}".`);
}

/* ---------- Response actions ---------- */

const ACTION_TEXT = {
  disable: (t) => [`Disable ${userName(t)}'s account (${t})?`, `Disable ${t}`],
  kill: (t) => [`End every VPN session for ${userName(t)} (${t})?`, `End ${t}'s VPN sessions`],
  rules: (t) => [`Remove every mailbox rule on ${userName(t)}'s mailbox (${t})?`, `Remove ${t}'s mailbox rules`],
  isolate: (t) => [`Move ${t} into the quarantine network? Nothing will be able to reach it.`, `Isolate ${t}`],
  quarantine: (t) => [`Quarantine ${t} on ${state.data.directory.quarantineHost}?`, "Quarantine the file"],
  block: (t) => [`Block ${t} at the mail gateway and the web proxy?`, `Block ${t}`],
  purge: (t) => [`Remove "${state.data.emails.find((m) => m.id === t)?.subject}" from every mailbox?`, "Purge from every mailbox"],
};

const NO_EFFECT = {
  disable: (t) => `${t} is disabled.`,
  kill: (t) => `${t} had no VPN sessions open. Nothing to end.`,
  rules: (t) => `${t} has no mailbox rules that send mail anywhere. Nothing removed.`,
  isolate: (t) => `${t} is isolated.`,
  quarantine: (t) => `${state.data.directory.quarantineHost}'s agent found nothing it could quarantine at ${t}. Check the path in the terminal.`,
  block: (t) => `${t} is blocked at the mail gateway and the proxy.`,
  purge: () => "Removed from every mailbox.",
};

function targetFor(kind) {
  if (["disable", "kill", "rules"].includes(kind)) return $("n5-acct-select").value;
  if (kind === "isolate") return $("n5-host-select").value;
  if (kind === "quarantine") return $("n5-quar-path").value;
  if (kind === "block") return $("n5-dom-select").value;
  return "";
}

function requestAction(kind, target) {
  if (state.over) return;
  const key = actionKey(kind, target);
  if (!key) {
    flashResp(kind === "quarantine" ? "Enter a full path that starts with /, like /var/tmp/file." : "Pick a target first.", "warn");
    return;
  }
  const t = key.split("|").slice(2).join("|");
  const [question] = ACTION_TEXT[kind](t);
  pendingAction = { kind, target: t };
  $("n5-confirm-title").textContent = `${ACTION_TEXT[kind](t)[1]}?`;
  $("n5-confirm-desc").textContent = question;
  $("n5-confirm-ok").textContent = ACTION_TEXT[kind](t)[1];
  respMessage("");
  $("n5-confirm-dialog").showModal();
  $("n5-confirm-cancel").focus();
}

function flashResp(text, kind = "info") {
  say(text);
  log(text, kind);
  respMessage(text, kind);
}

/** The line under the response forms: what the last action did, or why it couldn't run. */
function respMessage(text, kind = "info") {
  const node = $("n5-resp-msg");
  node.textContent = text;
  node.className = `n5-resp-msg is-${kind}`;
  node.hidden = !text;
}

async function doAction(kind, target) {
  if (state.over) return null;
  const key = actionKey(kind, target);
  if (!key) return null;
  const hash = await sha256Hex(key);
  const label = ACTION_TEXT[kind](target)[1];
  if (state.done.has(hash)) {
    flashResp(`${label}: already in place.`);
    return "repeat";
  }
  const { xp } = state.config;
  const grade = gradeAction(hash, state.data.actions);
  let points = 0;
  let text = state.data.actions.feedback[hash] ?? NO_EFFECT[kind](target);
  if (grade === "none" && kind === "quarantine") {
    log(`${label}: ${text}`, "warn");
    say(text);
    respMessage(text, "warn");
    state.actions.push({ at: state.minutes, label, grade: "missed", xp: 0, text });
    renderDone();
    return grade;
  }
  state.done.add(hash);
  if (grade === "right") {
    const group = rightGroupFor(hash, state.data.actions);
    if (group !== null && !state.rightEarned.has(group)) {
      state.rightEarned.add(group);
      points = xp.actionRight;
    }
  } else if (grade === "unneeded") points = xp.actionUnneeded;
  else if (grade === "wrong") points = xp.actionWrong;
  state.xp.actions += points;
  state.actions.push({ at: state.minutes, label, grade, xp: points, text, hash });
  play(grade === "wrong" ? "wrong" : "deploy");
  log(`${label}. ${text}${points ? ` (${signed(points)} XP)` : ""}`, grade === "wrong" ? "breach" : grade === "unneeded" ? "warn" : "deploy");
  say(text);
  respMessage(`${label}. ${text}`, grade === "wrong" ? "fail" : grade === "unneeded" ? "warn" : "ok");
  // The map follows along.
  if (kind === "isolate") {
    state.isolatedHosts.add(target);
    if (HOST_NODES[target]) map.setIsolated(HOST_NODES[target], true);
  }
  if (kind === "quarantine") map.deployPulse("fs");
  if (kind === "block") map.deployPulse("mx");
  if (kind === "rules" || kind === "purge") map.deployPulse("mbx");
  if (kind === "disable" || kind === "kill") map.deployPulse("idp");
  if (kind === "purge") {
    const rec = state.mail.get(target);
    if (rec) rec.purged = true;
    if (state.openMail === target) renderMailVerdict(state.data.emails.find((m) => m.id === target), rec);
    renderMailList();
  }
  renderDone();
  scheduleComplaints();
  updateHud({ bump: points !== 0 });
  if (grade === "wrong") strike(`${label}: ${text}`);
  return grade;
}

function renderDone() {
  const list = state.actions.map((a) =>
    el("li", { className: `n5-done-item is-${a.grade}` }, [
      el("span", { className: "mono dim", text: `${clock(a.at)} ` }),
      el("span", { text: a.label }),
      a.undone ? el("span", { className: "dim small", text: " (undone by the phone call)" }) : "",
    ]),
  );
  if (state.fwRight) list.push(el("li", { className: "n5-done-item" }, [el("span", { text: "kl-fw-01 drops the attacker's address at the edge" })]));
  $("n5-done-list").replaceChildren(...list);
  $("n5-done-empty").hidden = list.length > 0;
}

/* ---------- Firewall ---------- */

function sameList(a, b) {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

function fwCardView(c) {
  return el("div", { className: "fw-card" }, [
    el("p", { className: "bcard-title" }, [el("span", { className: `fw-action is-${c.action}`, text: c.action === "allow" ? "ALLOW" : "DENY" }), el("span", { className: "mono", text: ` ${c.name}` })]),
    el("p", { className: "bcard-rule mono", text: ruleText(c).replace(/^(ALLOW|DENY) /, "") }),
    el("p", { className: "bcard-note", text: c.note }),
  ]);
}

function renderFwState() {
  const changed = !sameList(state.fw.draft, state.fw.live);
  $("n5-fw-state").replaceChildren(changed ? tag("Draft not deployed", "amber") : tag("Draft matches what's live", "ok"));
  $("n5-fw-deploy").disabled = !changed || state.over;
  $("n5-fw-revert").disabled = !changed || state.over;
}

function deployFw() {
  if (state.over || sameList(state.fw.draft, state.fw.live)) return;
  state.fw.live = state.fw.draft.slice();
  play("deploy");
  map.deployPulse("fw");
  log(`Deployed kl-fw-01: ${plural(state.fw.live.length, "rule")} live.`, "deploy");
  say("Deployed.");
  if (!state.fwRight && firewallContains(liveRules(), state.data.firewall.flows)) {
    state.fwRight = true;
    state.xp.actions += state.config.xp.actionRight;
    log(`kl-fw-01 now drops 192.0.2.66 at the edge, and the portal and the VPN still work for everyone else (${signed(state.config.xp.actionRight)} XP).`, "blocked");
    renderDone();
    updateHud({ bump: true });
  }
  renderFwState();
  scheduleComplaints();
}

function revertFw() {
  state.fw.draft = state.fw.live.slice();
  fwBoard.set(state.fw.draft);
  renderFwState();
}

function testFw() {
  const rows = checkFirewallFlows(state.fw.draft.map((id) => state.fwCards.get(id)), state.data.firewall.flows);
  const failing = rows.filter((r) => !r.ok).length;
  $("n5-fw-summary").textContent = failing ? `${plural(failing, "check")} of ${rows.length} failed.` : `All ${rows.length} checks pass.`;
  $("n5-fw-results").replaceChildren(
    ...rows.map((r) =>
      el("tr", { className: r.ok ? "is-pass" : "is-fail" }, [
        el("td", {}, [tag(r.ok ? "Pass" : "Fail", r.ok ? "ok" : "fail")]),
        el("td", {}, [el("span", { text: r.label }), el("span", { className: "mono dim small", text: ` ${r.src} → ${r.dst} ${r.proto}/${r.port}` })]),
        el("td", { text: r.expect === "allow" ? "Should pass" : "Should be blocked" }),
        el("td", { className: "mono", text: r.result === "allow" ? `Passes (${r.rule})` : r.implicit ? "Blocked (implicit deny)" : `Blocked (${r.rule})` }),
      ]),
    ),
  );
  $("n5-fw-test-out").hidden = false;
  play(failing ? "unflag" : "correct");
}

/* ---------- Complaints (business broken by your changes) ---------- */

function broken() {
  return brokenServices({ rules: liveRules(), flows: state.data.firewall.flows, services: state.data.services, done: state.done });
}

function scheduleComplaints() {
  const now = new Set(broken().map((b) => b.id));
  for (const id of state.complaints.keys()) if (!now.has(id)) state.complaints.delete(id);
  for (const id of now) if (!state.complaints.has(id)) state.complaints.set(id, { dueAt: state.minutes + state.config.complaintDelayMinutes });
}

function complaintsDue() {
  const now = new Map(broken().map((b) => [b.id, b]));
  for (const [id, c] of state.complaints) {
    if (c.sent || c.dueAt !== state.minutes) continue;
    const row = now.get(id);
    if (!row) {
      state.complaints.delete(id);
      continue;
    }
    c.sent = true;
    page({ from: row.owner, time: clock(), text: row.complaint });
    log(`Complaint from ${row.owner}: ${row.complaint}`, "warn");
  }
}

/* ---------- The attacker's moves ---------- */

function wavesDue() {
  const due = scheduledWaves().filter((w) => w.at === state.minutes);
  for (const s of state.scheduled) if (s.at === state.minutes) due.push({ ...state.data.waves.find((w) => w.id === s.id), at: s.at });
  return due;
}

function fireWaves() {
  for (const wave of wavesDue()) {
    if (state.over) return;
    if (state.waves.has(wave.id)) continue;
    const outcome = waveOutcome(wave, { done: state.done, rules: liveRules() });
    state.waves.set(wave.id, { at: state.minutes, blocked: outcome.blocked, why: outcome.why, by: outcome.by });
    const { xp } = state.config;
    if (outcome.blocked) {
      if (!wave.conditional) state.xp.waves += xp.waveBlocked;
      play("blocked");
      banner(`Stopped: ${wave.title}`, wave.blockedText, "blocked");
      log(`${wave.title}: stopped, because ${outcome.why}. ${wave.blockedText}`, "blocked");
      map.attack(wave.route, { stopAt: outcome.stopAt });
      updateHud({ bump: !wave.conditional });
    } else {
      state.xp.waves += xp.waveSpread;
      for (const id of wave.spreadTo) state.compromised.add(id);
      banner(`Breach: ${wave.title}`, wave.spreadText, "breach");
      log(`${wave.title}: got through. ${wave.spreadText}`, "breach");
      map.attack(wave.route).then(() => wave.spreadTo.forEach((id) => map.setCompromised(id, true)));
      updateHud({ bump: true });
      strike(`${wave.title}: ${wave.spreadText}`);
    }
  }
}

/* ---------- The phone call ---------- */

function callDue() {
  const vish = state.data.calls.vish;
  if (state.callStarted || state.minutes !== vish.at) return;
  state.callStarted = true;
  runVishCall();
}

async function runVishCall() {
  const { vish } = state.data.calls;
  log(`Phone: ${vish.lcd}`, "info");
  const result = await placeCall(vish);
  if (state.over) return;
  const choice = result.choice ?? "ignore";
  const hash = await sha256Hex(`${vish.id}|${choice}`);
  const grade = hash === vish.rightHash ? "right" : vish.okHashes.includes(hash) ? "ok" : "wrong";
  state.call = { choice, grade, at: state.minutes };
  const { xp } = state.config;
  state.xp.call = grade === "right" ? xp.callRight : grade === "ok" ? xp.callOk : xp.callWrong;
  const said = {
    enable: "You turned the account back on and moved its MFA to the caller's phone.",
    callback: "You said you'd call back on the directory number.",
    refuse: "You refused and hung up.",
    ignore: result.answered ? "You hung up before deciding." : "You let it ring.",
  }[choice];
  log(`Phone call from "${vish.caller}" on ${vish.number}: ${said}`, grade === "wrong" ? "breach" : "info");
  const effect = vish.outcomes[choice]?.effect;
  if (effect) {
    for (const h of effect.undo ?? []) {
      if (state.done.delete(h)) {
        const a = state.actions.find((x) => x.hash === h);
        if (a) a.undone = true;
      }
    }
    log("tbell's account is active, and its sign-in approvals now go to (555) 010-0143, the caller's phone.", "breach");
    if (effect.triggers) {
      const wave = state.data.waves.find((w) => w.id === effect.triggers);
      if (wave && !state.scheduled.some((s) => s.id === wave.id)) state.scheduled.push({ id: wave.id, at: state.minutes + wave.delay });
    }
    renderDone();
  }
  updateHud({ bump: true });
  if (grade === "wrong") strike("You gave the caller tbell's account back, with MFA on his phone.");
  const then = vish.outcomes[choice]?.then;
  if (!state.over && then && state.data.calls[then]) {
    await placeCall(state.data.calls[then]);
    log(`You called Tariq Bell on the directory number, ${state.data.calls[then].number}. He was home in bed, and he never called.`, "info");
  }
  updateClockState();
}

/* ---------- Terminal ---------- */

function onCommand(raw) {
  if (state.over) return;
  const promptText = state.shell.prompt();
  const result = state.shell.run(raw);
  terminal.echo(promptText, result.input);
  if (!result.input.trim()) return;
  if (result.clear) terminal.clear();
  const lines = [...result.lines];
  const fresh = matchClues(result, state.data.terminal.clues).filter((id) => !state.found.has(id));
  if (fresh.length) {
    const byId = new Map(state.data.terminal.clues.map((c) => [c.id, c]));
    for (const id of fresh) {
      state.found.set(id, clock());
      state.xp.evidence += state.config.xp.clueFound;
      lines.push({ text: `[+] Evidence logged: ${byId.get(id).label} (+${state.config.xp.clueFound} XP)`, kind: "clue" });
    }
    play("correct");
    renderEvidence();
    updateHud({ bump: true });
  }
  terminal.print(lines);
  terminal.setPrompt(state.shell.prompt());
  terminal.announce(lines.length ? lines : [{ text: "Done. No output." }]);
}

/* ---------- SIEM ---------- */

function visibleEvents() {
  const now = shiftStartMs + state.minutes * 60000 + 59999;
  return logs.events.filter((e) => e.ms <= now);
}

function setSiemStatus(text) {
  $("n5-q-status").textContent = text;
}

function runSearch(text) {
  const query = text.trim();
  if (!query) return;
  searchHistory = [...searchHistory.filter((q) => q !== query), query].slice(-30);
  searchIndex = null;
  let result;
  try {
    result = runQuery(visibleEvents(), parseQuery(query, logs.fields));
  } catch (error) {
    if (!(error instanceof QueryError)) throw error;
    setSiemStatus(`That search can't run: ${error.message}`);
    $("n5-q-results").replaceChildren();
    return;
  }
  renderResults(result);
}

function stampOf(event) {
  return event.text.slice(0, 19);
}

function renderResults(result) {
  const cap = state.config.resultRows;
  const box = $("n5-q-results");
  const shown = result.rows.slice(0, cap);
  if (result.kind === "table") {
    box.replaceChildren(
      el("table", { className: "siem-table is-stats" }, [
        el("caption", { className: "sr-only", text: "Search results table" }),
        el("thead", {}, [el("tr", {}, result.columns.map((c) => el("th", { text: c, attrs: { scope: "col" } })))]),
        el("tbody", {}, shown.map((row) => el("tr", {}, result.columns.map((c) => el("td", { className: c === "count" ? "num" : "mono", text: String(row[c]) }))))),
      ]),
    );
    setSiemStatus(`${plural(result.matched, "event")} matched, ${plural(result.rows.length, "row")}. Logs up to ${clock()}.`);
    return;
  }
  if (!result.rows.length) {
    box.replaceChildren(el("p", { className: "siem-empty", text: "No events match. Check the field names and values, or widen the search." }));
    setSiemStatus(`No events matched. Logs up to ${clock()}.`);
    return;
  }
  const rows = shown.map((event) => {
    const pinned = state.pins.some((p) => p.id === event.id);
    const pin = el("button", { className: "btn btn-small pin-btn", text: pinned ? "Pinned" : "Pin", attrs: { type: "button", "aria-label": `Pin the ${event.source} line at ${stampOf(event)}` } });
    pin.disabled = pinned || state.over;
    pin.addEventListener("click", () => pinEvent(event, pin));
    return el("tr", { className: pinned ? "is-pinned" : "" }, [
      el("td", { className: "siem-time mono", text: stampOf(event) }),
      el("td", { className: "siem-src" }, [el("span", { className: `src-tag src-${event.source}`, text: event.source })]),
      el("td", { className: "siem-line mono", text: event.text.slice(20) }),
      el("td", { className: "siem-pin" }, [pin]),
    ]);
  });
  box.replaceChildren(
    el("table", { className: "siem-table" }, [
      el("caption", { className: "sr-only", text: "Matching log lines" }),
      el("thead", {}, [el("tr", {}, [el("th", { text: "Time", attrs: { scope: "col" } }), el("th", { text: "Source", attrs: { scope: "col" } }), el("th", { text: "Event", attrs: { scope: "col" } }), el("th", { attrs: { scope: "col" } }, [el("span", { className: "sr-only", text: "Pin" })])])]),
      el("tbody", {}, rows),
    ]),
  );
  const more = result.rows.length > cap ? ` Showing the first ${cap}: narrow it down, or add | tail, | sort, or | count by.` : "";
  setSiemStatus(`${plural(result.matched, "event")} matched${result.rows.length !== result.matched ? `, ${result.rows.length} after the pipes` : ""}.${more} Logs up to ${clock()}.`);
}

function flashPin(text, kind) {
  const node = $("n5-pin-flash");
  node.textContent = text;
  node.className = `pin-flash is-${kind}`;
  node.hidden = false;
}

function pinEvent(event, button) {
  if (state.over || state.pins.some((p) => p.id === event.id)) return;
  if (state.pins.length >= state.config.maxPins) {
    flashPin(`You've used all ${state.config.maxPins} pins.`, "warn");
    return;
  }
  const matched = cluesForEvent(event, state.data.logClues, logs.fields);
  const fresh = matched.filter((id) => !state.found.has(id));
  state.pins.push({ id: event.id, clues: matched, fresh });
  const { xp } = state.config;
  if (fresh.length) {
    const byId = new Map(state.data.logClues.map((c) => [c.id, c]));
    for (const id of fresh) state.found.set(id, clock());
    state.xp.evidence += fresh.length * xp.clueFound;
    flashPin(`Evidence logged: ${fresh.map((id) => byId.get(id).label).join("; ")} (+${fresh.length * xp.clueFound} XP)`, "ok");
    play("correct");
  } else if (matched.length) {
    flashPin("Pinned. It backs up evidence you already have.", "info");
    play("flag");
  } else {
    state.xp.evidence += xp.wrongPin;
    flashPin(`Pinned, but it isn't part of the attack (${signed(xp.wrongPin)} XP).`, "warn");
    play("unflag");
  }
  button.textContent = "Pinned";
  button.disabled = true;
  button.closest("tr")?.classList.add("is-pinned");
  renderEvidence();
  updateHud({ bump: true });
}

/* ---------- Evidence and case file ---------- */

function renderEvidence() {
  const byId = new Map(allClues().map((c) => [c.id, c]));
  const items = [...state.found].map(([id, at]) => el("li", { className: "evidence-item" }, [el("span", { className: "evidence-time mono", text: at }), el("span", { text: byId.get(id).label })]));
  $("n5-evidence-list").replaceChildren(...items);
  $("n5-evidence-empty").hidden = items.length > 0;
  $("n5-evidence-count").textContent = `${state.found.size}/${allClues().length}`;
}

function updateCaseCount() {
  $("n5-tab-case-count").textContent = state.filed ? "Filed" : `${caseFile.filledCount()}/${state.data.caseFile.length}`;
}

function requestFile() {
  if (state.over || state.filed) return;
  const invalid = caseFile.validateAll();
  const summary = $("n5-cf-summary");
  if (invalid.length) {
    summary.textContent = `Fix ${invalid.length === 1 ? "1 field" : `${invalid.length} fields`} before filing: ${invalid.map((q) => q.label).join(", ")}.`;
    summary.hidden = false;
    caseFile.focusField(invalid[0]);
    return;
  }
  summary.hidden = true;
  const blanks = caseFile.blankQuestions();
  $("n5-submit-blanks").hidden = blanks.length === 0;
  $("n5-submit-blanks").replaceChildren(...blanks.map((q) => el("li", { text: `Blank: ${q.label}` })));
  $("n5-submit-dialog").showModal();
}

function fileCase() {
  $("n5-submit-dialog").close();
  if (state.over || state.filed) return;
  state.filed = { at: state.minutes, responses: caseFile.responses() };
  caseFile.setDisabled(true);
  $("n5-cf-submit-btn").disabled = true;
  $("n5-cf-note").textContent = `Filed at ${clock()}. Graded at the end of the shift.`;
  log("Case file filed. It's graded at the end of the shift.", "deploy");
  updateCaseCount();
}

/* ---------- End of the night ---------- */

function breach() {
  if (state.over) return;
  state.breachedAt = state.minutes;
  endShift({ breached: true });
}

async function endShift({ breached: lost = false } = {}) {
  if (state.over) return;
  state.over = true;
  stopClock();
  terminal.lock(lost ? `Breach at ${clock()}` : "Session closed at 6:00 AM");
  for (const id of ["n5-help-dialog", "n5-confirm-dialog", "n5-submit-dialog"]) if ($(id).open) $(id).close();
  caseFile.setDisabled(true);
  const responses = state.filed?.responses ?? caseFile.responses();
  const grades = await gradeCaseFile(state.data.caseFile, responses);
  renderReport({ grades, responses, lost });
  updateHud();
  play("clockOut");
  showScreen("n5-results");
  if (lost) {
    await card({ stamp: `REC  CH-05  SOC-WS-07  ${state.data.shiftDate}  ${clockStamp()}`, title: "BREACHED", sub: `Three strikes at ${clock()}. The day crew is on the way in.`, ms: 3200, tone: "breach" });
  } else {
    await shiftOver({ night: NIGHT, shiftDate: state.data.shiftDate });
  }
  $("n5-results-title").setAttribute("tabindex", "-1");
  $("n5-results-title").focus({ preventScroll: true });
  const call = lost ? state.data.calls.breach : state.data.calls.final;
  if (isScreenVisible("n5-results")) {
    await placeCall(call);
    noteHeard(call.id);
  }
}

function clockStamp() {
  const m = state.config.shiftStartHour * 60 + state.minutes;
  return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}:00`;
}

function finalParts(grades) {
  const { xp } = state.config;
  // Emails that arrived and were never answered.
  let unanswered = 0;
  for (const rec of state.mail.values()) if (!rec.verdict) unanswered += 1;
  const mail = state.xp.mail + unanswered * xp.emailUnanswered;
  const brokenNow = broken();
  // The all-working bonus is for the morning after a survived night; a breach earns none.
  const services = brokenNow.length ? brokenNow.length * xp.serviceBroken : state.breachedAt === null ? xp.servicesAllUp : 0;
  return {
    mail,
    unanswered,
    waves: state.xp.waves,
    call: state.call ? state.xp.call : 0,
    actions: state.xp.actions,
    evidence: state.xp.evidence,
    caseFile: caseFileXp(grades, xp),
    survived: state.breachedAt === null ? xp.survived : 0,
    services,
    brokenNow,
  };
}

function reviewItem({ pass, partial = false, status, head, title, lines }) {
  return el("li", { className: `review-item${pass ? " is-pass" : partial ? " is-partial" : ""}` }, [
    el("div", { className: "review-head" }, [status, ...head.map((text) => el("span", { text }))]),
    el("div", { className: "review-body" }, [el("h3", { text: title }), ...lines.filter(Boolean)]),
  ]);
}

function renderReport({ grades, responses, lost }) {
  const { debrief, briefing, caseFile: questions } = state.data;
  const parts = finalParts(grades);
  state.finalXp = parts.mail + parts.waves + parts.call + parts.actions + parts.evidence + parts.caseFile + parts.survived + parts.services;
  const rank = rankFor(state.finalXp, maxPossibleXp(state.data), state.config.ranks);
  const total = scheduledWaves().length;
  const stopped = scheduledWaves().filter((w) => state.waves.get(w.id)?.blocked).length;
  const answered = [...state.mail.values()].filter((r) => r.verdict);
  const rightMail = answered.filter((r) => r.right).length;
  const correct = grades.filter((g) => g.correct).length;

  $("n5-results-report-id").textContent = `${briefing.caseId}-N${NIGHT}`;
  $("n5-results-filed").textContent = lost ? `Breached at ${clock(state.breachedAt)} · Case ${briefing.caseId}` : `Survived to ${clock(shiftMinutes())} · Case ${briefing.caseId}`;
  $("n5-results-title").textContent = lost
    ? "Breached."
    : state.strikes.length === 0 && stopped === total
      ? "Clean night. Nothing happened, because of you."
      : "You made it to six.";
  $("n5-results-rank").textContent = rank;

  const stats = [
    ["Strikes", `${state.strikes.length} / ${state.config.maxStrikes}`],
    ["Attacks stopped", `${stopped} / ${total}`],
    ["Emails called right", `${rightMail} / ${state.data.emails.length}`],
    ["Phone call", !state.call ? "Didn't happen" : { right: "Verified", ok: "Didn't fall for it", wrong: "Fell for it" }[state.call.grade]],
    ["Response steps that counted", `${state.rightEarned.size + (state.fwRight ? 1 : 0)} / ${state.data.actions.rightGroups.length + 1}`],
    ["Evidence found", `${state.found.size} / ${allClues().length}`],
    ["Case file answers right", `${correct} / ${questions.length}`],
    ["Mail XP", signed(parts.mail)],
    ["Attack XP", signed(parts.waves)],
    ["Call XP", signed(parts.call)],
    ["Response XP", signed(parts.actions)],
    ["Evidence XP", signed(parts.evidence)],
    ["Case file XP", signed(parts.caseFile)],
    ["Survival XP", signed(parts.survived)],
    ["Services XP", signed(parts.services)],
    ["Final XP", String(state.finalXp)],
  ];
  $("n5-results-stats").replaceChildren(...stats.flatMap(([label, value]) => [el("dt", { text: label }), el("dd", { text: value })]));

  const { best, isNewBest } = saveNightResult(NIGHT, { xp: state.finalXp, rank });
  $("n5-results-best").textContent = isNewBest ? "New personal best. Saved to your file." : `Your best on file: ${best.bestXp} XP, ${best.bestRank}`;

  renderStrikeReview();
  renderWaveReview();
  renderMailReview(parts);
  renderActionReview();
  renderReview({ list: $("n5-case-review"), summary: $("n5-case-summary") }, questions, grades, responses, { correctAnswer: state.config.xp.correctAnswer, wrongAnswer: state.config.xp.wrongAnswer });
  if (!state.filed) $("n5-case-summary").textContent += " You didn't file it, so it was filed as it stood.";
  renderTimeline($("n5-timeline"), debrief.timeline, new Set(state.found.keys()), { seenText: "Found", unseenText: "Not found" });
  renderServicesReview(parts.brokenNow);
  $("n5-recs").replaceChildren(...debrief.recommendations.map((text) => el("li", { text })));
  $("n5-epilogue").textContent = lost ? `${debrief.epilogue} This time the attacker won the night. Work the shift again: it's the same attacker, and now you know their moves.` : debrief.epilogue;
}

function renderStrikeReview() {
  const n = state.strikes.length;
  $("n5-strike-summary").textContent = n === 0 ? "No strikes. Every call you made held up." : `${plural(n, "strike")} of ${state.config.maxStrikes}.`;
  $("n5-strike-review").replaceChildren(
    ...state.strikes.map((s, i) => reviewItem({ pass: false, status: tag(`Strike ${i + 1}`, "fail"), head: [clock(s.at)], title: s.text, lines: [] })),
  );
}

function renderWaveReview() {
  const { xp } = state.config;
  const rows = state.data.waves
    .filter((w) => !w.conditional || state.waves.has(w.id))
    .map((w) => {
      const rec = state.waves.get(w.id);
      let status;
      let points = 0;
      if (!rec) status = tag("Didn't happen", "muted");
      else if (!rec.blocked) {
        status = tag("Got through", "fail");
        points = xp.waveSpread;
      } else {
        status = tag("Stopped", "ok");
        points = w.conditional ? 0 : xp.waveBlocked;
      }
      return reviewItem({
        pass: rec?.blocked,
        status,
        head: [rec ? clock(rec.at) : clock(w.at ?? 0), `from ${w.from}`, `${signed(points)} XP`],
        title: w.title,
        lines: [
          el("p", { className: "review-prompt", text: w.summary }),
          rec ? el("p", { className: `review-answer ${rec.blocked ? "is-pass" : "is-fail"}`, text: rec.blocked ? `Stopped, because ${rec.why}.` : `Got through: ${rec.why}.` }) : null,
          el("p", { className: "review-why", text: w.explanation }),
        ],
      });
    });
  const vish = state.data.calls.vish;
  if (state.call || state.minutes >= vish.at) {
    const g = state.call?.grade ?? "ok";
    const said = { enable: "You gave the account back, with MFA on the caller's phone.", callback: "You called Tariq back on the directory number.", refuse: "You refused and hung up.", ignore: "You didn't act on it." }[state.call?.choice ?? "ignore"];
    rows.push(
      reviewItem({
        pass: g === "right",
        partial: g === "ok",
        status: g === "right" ? tag("Verified", "ok") : g === "ok" ? tag("Safe, not verified", "amber") : tag("Fell for it", "fail"),
        head: [clock(vish.at), `Phone, ${vish.number}`, `${signed(g === "right" ? xp.callRight : g === "ok" ? xp.callOk : xp.callWrong)} XP`],
        title: "\"Tariq\" calls from the airport",
        lines: [el("p", { className: `review-answer ${g === "wrong" ? "is-fail" : "is-pass"}`, text: said }), el("p", { className: "review-why", text: vish.explanation })],
      }),
    );
  }
  $("n5-wave-review").replaceChildren(...rows);
}

function renderMailReview(parts) {
  const { xp } = state.config;
  const items = state.data.emails
    .filter((m) => state.mail.has(m.id))
    .map((m) => {
      const rec = state.mail.get(m.id);
      const points = !rec.verdict ? xp.emailUnanswered : rec.right ? xp.emailRight : xp.emailWrong;
      const status = !rec.verdict ? tag("Left unanswered", "fail") : rec.right ? tag("Right call", "ok") : tag("Wrong call", "fail");
      const line = !rec.verdict ? "You didn't call it before the shift ended." : `You ${rec.verdict === "phishing" ? "reported" : "trusted"} it${rec.purged ? " and purged it" : ""}.`;
      return reviewItem({
        pass: rec.right === true,
        status,
        head: [m.received, `${signed(points)} XP`],
        title: m.subject,
        lines: [el("p", { className: "review-prompt", text: `From ${m.from.name} <${m.from.address}>` }), el("p", { className: `review-answer ${rec.right ? "is-pass" : "is-fail"}`, text: line }), el("p", { className: "review-why", text: m.explanation })],
      });
    });
  if (parts.unanswered) items.push(el("li", { className: "dim", text: `${plural(parts.unanswered, "email")} left unanswered: ${signed(parts.unanswered * xp.emailUnanswered)} XP.` }));
  $("n5-mail-review").replaceChildren(...items);
}

function renderActionReview() {
  const labels = { right: ["Needed", "ok"], ok: ["Fine", "muted"], unneeded: ["More than needed", "amber"], wrong: ["Hurt the business", "fail"], none: ["No effect", "muted"], missed: ["Nothing found", "muted"] };
  const items = state.actions.map((a) => {
    const [text, kind] = labels[a.grade] ?? labels.none;
    return reviewItem({ pass: a.grade === "right", partial: a.grade === "unneeded", status: tag(text, kind), head: [clock(a.at), `${signed(a.xp)} XP`], title: a.label + (a.undone ? " (undone by the phone call)" : ""), lines: [el("p", { className: "review-why", text: a.text })] });
  });
  if (state.fwRight) items.push(reviewItem({ pass: true, status: tag("Needed", "ok"), head: [`${signed(state.config.xp.actionRight)} XP`], title: "Dropped 192.0.2.66 at kl-fw-01", lines: [el("p", { className: "review-why", text: "A deny for one address, above vpn-in, cut the attacker off at the edge without touching the customer portal or anyone else's VPN." })] }));
  $("n5-action-review").replaceChildren(...items);
  const needed = state.data.actions.rightGroups.length + 1;
  const got = state.rightEarned.size + (state.fwRight ? 1 : 0);
  $("n5-actions-summary").textContent = `${got} of ${needed} containment steps in place. The full set: disable tbell, end its VPN session, remove its mailbox rule, quarantine /var/tmp/.kfc/kcrypt on kl-fs-01, block harborpoint-fuel.co and kestrel-sso.net, purge the first email, and drop 192.0.2.66 at the firewall.`;
}

function renderServicesReview(brokenNow) {
  const bad = new Set(brokenNow.map((b) => b.id));
  const rows = [...state.data.firewall.flows.filter((f) => f.kind === "business"), ...state.data.services];
  const touched = rows.filter((r) => bad.has(r.id) || state.data.firewall.flows.some((f) => f.id === r.id));
  $("n5-services-review").replaceChildren(
    ...touched.map((r) => el("li", { className: bad.has(r.id) ? "is-fail" : "is-pass" }, [tag(bad.has(r.id) ? "Broken" : "Working", bad.has(r.id) ? "fail" : "ok"), el("span", { text: ` ${r.label}` })])),
  );
  $("n5-services-summary").textContent = brokenNow.length ? `${plural(brokenNow.length, "service")} broken when the day crew came in.` : "Every business service was working at 6 AM.";
}

/* ---------- Handoff and starting the shift ---------- */

function briefingParagraphs() {
  return state.data.briefing.paragraphs.map((p) => p.replace("{realMinutes}", String(realMinutes())));
}

function renderBriefing() {
  const { briefing, title } = state.data;
  const { shiftStartHour, shiftEndHour, maxStrikes } = state.config;
  $("n5-briefing-title").textContent = title;
  $("n5-briefing-ticket").textContent = briefing.caseId;
  $("n5-ticket-field").textContent = briefing.caseId;
  $("n5-briefing-from").textContent = briefing.from;
  $("n5-briefing-console").textContent = briefing.console;
  $("n5-briefing-shift").textContent = `${formatClock(shiftStartHour * 60)} to ${formatClock(shiftEndHour * 60)}`;
  $("n5-briefing-priority").textContent = briefing.priority;
  $("n5-briefing-strikes").textContent = `${maxStrikes} wrong calls and the night is lost`;
  $("n5-briefing-time").textContent = `Real time: about ${realMinutes()} minutes for the whole shift`;
  $("n5-briefing-body").replaceChildren(...briefingParagraphs().map((text) => el("p", { text })));
  const best = getNightBest(NIGHT);
  $("n5-briefing-best").hidden = !best;
  $("n5-briefing-best").textContent = best ? `Your best on file: ${best.bestXp} XP, ${best.bestRank}` : "";
  $("n5-help-title").textContent = `Case ${briefing.caseId}: handoff`;
  $("n5-help-from").textContent = `From ${briefing.from}`;
  $("n5-help-body").replaceChildren(...briefingParagraphs().map((text) => el("p", { text })));
  const lists = document.querySelectorAll("#screen-n5-briefing .legend, #screen-n5-briefing .legend-title");
  $("n5-help-legend").replaceChildren(...[...lists].map((node) => node.cloneNode(true)));
}

export function openBriefing() {
  renderBriefing();
  showScreen("n5-briefing");
  $("n5-start-btn").focus({ preventScroll: true });
}

function resetState() {
  stopClock();
  Object.assign(state, {
    minutes: 0,
    acc: 0,
    paused: false,
    over: false,
    breachedAt: null,
    finalXp: null,
    strikes: [],
    mail: new Map(),
    openMail: null,
    done: new Set(),
    actions: [],
    isolatedHosts: new Set(),
    rightEarned: new Set(),
    fwRight: false,
    fw: { draft: state.data.firewall.start.slice(), live: state.data.firewall.start.slice() },
    waves: new Map(),
    scheduled: [],
    call: null,
    callStarted: false,
    complaints: new Map(),
    compromised: new Set(),
    found: new Map(),
    pins: [],
    filed: null,
    warned: new Set(),
    paged: new Set(),
    xp: { mail: 0, waves: 0, call: 0, actions: 0, evidence: 0 },
  });
  state.shell = createShell({ ...state.data.terminal, shiftDate: state.data.shiftDate }, { now: () => state.config.shiftStartHour * 60 + state.minutes });
}

async function startShift() {
  resetState();
  clearPager();
  map.resetMap();
  fwBoard.set(state.fw.draft);
  renderFwState();
  $("n5-fw-test-out").hidden = true;
  $("n5-log").replaceChildren();
  $("n5-log-empty").hidden = false;
  $("n5-tab-log-count").textContent = "0";
  $("n5-alert").hidden = true;
  $("n5-email").hidden = true;
  $("n5-mail-empty").hidden = false;
  $("n5-q-results").replaceChildren();
  $("n5-q-input").value = "";
  setSiemStatus("Ready. Nothing searched yet.");
  $("n5-pin-flash").hidden = true;
  $("n5-quar-path").value = "";
  respMessage("");
  caseFile.reset();
  $("n5-cf-submit-btn").disabled = false;
  $("n5-cf-summary").hidden = true;
  $("n5-cf-note").textContent = "Filing locks your answers; the shift keeps going. At 6:00 AM the case file is filed as is.";
  terminal.reset();
  terminal.setPrompt(state.shell.prompt());
  terminal.print([...state.data.terminal.host.loginBanner.map((text) => ({ text })), { text: "" }, { text: "Type help for commands. Your case notes: cat CASE-README.txt", kind: "note" }]);
  deliverMail({ quiet: true });
  renderMailList();
  renderDone();
  renderEvidence();
  updateCaseCount();
  selectTab("mail");
  updateHud();
  showScreen("incident");
  await nightIntro({ night: NIGHT, title: state.data.title.replace(/^Night \d+: /, ""), shiftDate: state.data.shiftDate });
  if (!isScreenVisible("incident")) return;
  log("Shift started. Rhea is calling.", "info");
  await placeCall(state.data.calls.brief);
  noteHeard(state.data.calls.brief.id);
  if (!isScreenVisible("incident") || state.over) return;
  log("The clock is running. Three strikes and Kestrel is breached.", "warn");
  startClock();
  $("n5-tab-mail").focus({ preventScroll: true });
}

/* ---------- Tabs ---------- */

function selectTab(name, { focus = false } = {}) {
  for (const t of TABS) {
    const on = t === name;
    const button = $(`n5-tab-${t}`);
    button.setAttribute("aria-selected", String(on));
    button.tabIndex = on ? 0 : -1;
    $(`n5-panel-${t}`).hidden = !on;
  }
  if (focus) $(`n5-tab-${name}`).focus();
  if (name === "term" && !state.over && !focus) terminal?.focus();
}

function onTabKey(event) {
  const index = TABS.findIndex((t) => `n5-tab-${t}` === event.target.id);
  if (index < 0) return;
  let next = null;
  if (event.key === "ArrowRight") next = (index + 1) % TABS.length;
  else if (event.key === "ArrowLeft") next = (index - 1 + TABS.length) % TABS.length;
  else if (event.key === "Home") next = 0;
  else if (event.key === "End") next = TABS.length - 1;
  if (next === null) return;
  event.preventDefault();
  selectTab(TABS[next], { focus: true });
}

/* ---------- Hooks for the app shell ---------- */

export function isShiftInProgress() {
  return isScreenVisible("incident") && !state.over;
}

export function openHelp() {
  if (!isScreenVisible("incident")) return;
  $("n5-help-dialog").showModal();
}

export function onProgressReset() {
  $("n5-briefing-best").hidden = true;
  $("n5-briefing-best").textContent = "";
  if (isScreenVisible("n5-results")) $("n5-results-best").textContent = "No saved best score on file.";
}

/* ---------- Setup ---------- */

function validateData(data) {
  const c = data?.config;
  const ok =
    c &&
    c.xp &&
    Array.isArray(c.ranks) &&
    c.ranks.length > 0 &&
    Number.isFinite(c.msPerGameMinute) &&
    c.msPerGameMinute >= 50 &&
    Number.isInteger(c.maxStrikes) &&
    c.maxStrikes > 0 &&
    data.net &&
    Array.isArray(data.emails) &&
    data.emails.every((m) => typeof m.verdictHash === "string" && Array.isArray(m.body)) &&
    data.directory &&
    data.actions &&
    ["right", "ok", "unneeded", "wrong", "rightGroups"].every((k) => Array.isArray(data.actions[k])) &&
    Array.isArray(data.firewall?.cards) &&
    Array.isArray(data.firewall?.flows) &&
    Array.isArray(data.services) &&
    Array.isArray(data.waves) &&
    data.waves.every((w) => Array.isArray(w.blockedBy)) &&
    data.calls?.brief &&
    data.calls?.vish &&
    data.calls?.final &&
    data.calls?.breach &&
    data.terminal?.host &&
    data.terminal?.fs &&
    data.logs?.generators &&
    Array.isArray(data.logClues) &&
    Array.isArray(data.caseFile) &&
    data.debrief;
  if (!ok) throw new Error("Night 5 data is malformed.");
  return data;
}

function option(value, text) {
  return el("option", { text, attrs: { value } });
}

function buildResponseForm() {
  const { users, hosts, domains, quarantineHost } = state.data.directory;
  $("n5-acct-select").replaceChildren(option("", "Choose an account"), ...users.map((u) => option(u.id, `${u.id} · ${u.name}, ${u.title}`)));
  $("n5-host-select").replaceChildren(option("", "Choose a host"), ...hosts.map((h) => option(h.id, `${h.id} · ${h.note}`)));
  $("n5-dom-select").replaceChildren(option("", "Choose a domain"), ...domains.map((d) => option(d, d)));
  $("n5-q-host").textContent = quarantineHost;
}

function buildGuide() {
  const { sources, fieldGuide, examples } = state.data.logs;
  $("n5-q-sources").replaceChildren(...Object.entries(sources).flatMap(([id, s]) => [el("dt", {}, [el("span", { className: `src-tag src-${id}`, text: id }), ` ${s.label}`]), el("dd", { text: s.about })]));
  $("n5-q-fields").replaceChildren(...fieldGuide.map(([f, what]) => el("tr", {}, [el("td", { className: "mono", text: f }), el("td", { text: what })])));
  $("n5-q-examples").replaceChildren(
    ...examples.map((q) => {
      const b = el("button", { className: "btn btn-small mono", text: q, attrs: { type: "button" } });
      b.addEventListener("click", () => {
        $("n5-q-input").value = q;
        runSearch(q);
      });
      return el("li", {}, [b]);
    }),
  );
}

function closeOnBackdrop(dialog) {
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) dialog.close();
  });
}

export function init({ onExit }) {
  exitToMenu = onExit;
  $("n5-start-btn").addEventListener("click", startShift);
  $("n5-briefing-back-btn").addEventListener("click", () => exitToMenu());
  $("n5-results-menu-btn").addEventListener("click", () => exitToMenu());
  $("n5-replay-btn").addEventListener("click", startShift);

  $("n5-pause").addEventListener("click", () => {
    state.paused = !state.paused;
    log(state.paused ? "Clock paused." : "Clock running again.", "info");
    updateClockState();
  });
  $("n5-speed").addEventListener("click", () => {
    state.speed = SPEEDS[(SPEEDS.indexOf(state.speed) + 1) % SPEEDS.length];
    updateClockState();
  });
  document.addEventListener("visibilitychange", () => {
    if (isShiftInProgress()) updateClockState();
  });

  for (const t of TABS) {
    $(`n5-tab-${t}`).addEventListener("click", () => selectTab(t));
    $(`n5-tab-${t}`).addEventListener("keydown", onTabKey);
  }

  $("n5-report").addEventListener("click", () => judgeMail("phishing"));
  $("n5-trust").addEventListener("click", () => judgeMail("legitimate"));
  $("n5-purge").addEventListener("click", () => requestAction("purge", state.openMail));

  for (const button of document.querySelectorAll("#n5-panel-resp [data-action]")) {
    button.addEventListener("click", () => requestAction(button.dataset.action, targetFor(button.dataset.action)));
  }
  $("n5-confirm-cancel").addEventListener("click", () => {
    pendingAction = null;
    $("n5-confirm-dialog").close();
  });
  $("n5-confirm-ok").addEventListener("click", () => {
    const a = pendingAction;
    pendingAction = null;
    $("n5-confirm-dialog").close();
    if (a) doAction(a.kind, a.target);
  });
  closeOnBackdrop($("n5-confirm-dialog"));

  $("n5-fw-deploy").addEventListener("click", deployFw);
  $("n5-fw-revert").addEventListener("click", revertFw);
  $("n5-fw-test").addEventListener("click", testFw);

  $("n5-q-form").addEventListener("submit", (event) => {
    event.preventDefault();
    runSearch($("n5-q-input").value);
  });
  $("n5-q-input").addEventListener("keydown", (event) => {
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    if (!searchHistory.length) return;
    event.preventDefault();
    if (searchIndex === null) searchIndex = searchHistory.length;
    searchIndex = Math.max(0, Math.min(searchHistory.length, searchIndex + (event.key === "ArrowUp" ? -1 : 1)));
    $("n5-q-input").value = searchHistory[searchIndex] ?? "";
  });

  $("n5-cf-submit-btn").addEventListener("click", requestFile);
  $("n5-submit-cancel").addEventListener("click", () => $("n5-submit-dialog").close());
  $("n5-submit-confirm").addEventListener("click", fileCase);
  closeOnBackdrop($("n5-submit-dialog"));

  $("n5-alert-dismiss").addEventListener("click", () => {
    $("n5-alert").hidden = true;
  });
  $("n5-help-close").addEventListener("click", () => $("n5-help-dialog").close());
  $("n5-help-call").addEventListener("click", () => {
    $("n5-help-dialog").close();
    placeCall(state.data.calls.brief, { replay: true });
  });
  closeOnBackdrop($("n5-help-dialog"));
}

/** Fetch and check Night 5's data, and build the shell, logs, board, and map. Returns the data; throws if it can't load. */
export async function load() {
  const response = await fetch(DATA_URL, { headers: { Accept: "application/json" } });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  state.data = validateData(await response.json());
  state.config = state.data.config;
  state.fwCards = new Map(state.data.firewall.cards.map((c) => [c.id, { ...c, className: `is-${c.action}` }]));
  shiftStartMs = isoMs(`${state.data.shiftDate}T00:00:00`) + state.config.shiftStartHour * 3600000;
  logs = buildLogs(state.data.logs);
  for (const call of ["brief", "final", "breach"]) registerCall(state.data.calls[call]);

  terminal = createTerminal(
    { output: $("n5-term-output"), input: $("n5-term-input"), prompt: $("n5-term-prompt"), live: $("n5-term-live"), hint: $("n5-term-hint"), keys: $("n5-term-keys") },
    {
      onCommand,
      onComplete: (text) => state.shell.complete(text),
      getHistory: () => state.shell?.history ?? [],
      maxInput: state.data.terminal.config.maxInputLength,
      scrollbackLines: state.data.terminal.config.scrollbackLines,
    },
  );
  caseFile = createCaseFile($("n5-cf-fields"), state.data.caseFile, { prefix: "n5cf", onChange: updateCaseCount });
  fwBoard = createBoard({
    list: $("n5-fw-list"),
    library: $("n5-fw-lib"),
    cards: state.fwCards,
    render: fwCardView,
    name: "rule",
    announce: say,
    onChange: (ids) => {
      state.fw.draft = ids;
      renderFwState();
    },
  });
  map.buildMap($("n5-map"), state.data.net);
  state.fw = { draft: state.data.firewall.start.slice(), live: state.data.firewall.start.slice() };
  fwBoard.set(state.fw.draft);
  state.shell = createShell({ ...state.data.terminal, shiftDate: state.data.shiftDate }, { now: () => state.config.shiftStartHour * 60 + state.minutes });
  buildResponseForm();
  buildGuide();
  renderBriefing();
  return state.data;
}

// Exposed for the scripted play-through (test/night5-play.mjs); not used by the game.
export const _test = {
  state,
  advanceMinute,
  doAction,
  deployFw,
  judgeMailFor: async (id, verdict) => {
    state.openMail = id;
    await judgeMail(verdict);
  },
  setFwDraft: (ids) => {
    fwBoard.set(ids);
    state.fw.draft = ids.slice();
    renderFwState();
  },
  runCommand: (text) => onCommand(text),
  search: (text) => runSearch(text),
  pinFirst: (text) => {
    runSearch(text);
    const ev = runQuery(visibleEvents(), parseQuery(text, logs.fields)).rows[0];
    const button = $("n5-q-results").querySelector(".pin-btn");
    if (ev && button) pinEvent(ev, button);
  },
  caseFile: () => caseFile,
  fileCase: () => {
    state.filed = null;
    fileCase();
  },
};
