/**
 * Night 4: Lockdown.
 *
 * Driven by data/night4.json. The player rebuilds kl-fw-01's rules and
 * ns1's DNS policy by dragging cards, lines up the cleanup runbook for
 * kl-rpt-01, and answers coworkers' requests and one phone call, while the
 * attacker tries five ways back in. The clock runs in real time
 * (config.msPerGameMinute per game minute) and only stops for phone calls,
 * the handoff dialog, the pause button, or a hidden tab.
 *
 *   - Drafts change nothing until they're deployed. Test runs a draft
 *     against known good and bad traffic for free.
 *   - Each attempt fires at its minute and is checked against what's
 *     deployed then (lockdown/policy.js). Stopped: xp.attemptBlocked.
 *     Through: xp.attemptSpread, and the map shows where it got to.
 *   - Requests and the phone call are graded at 6 AM (verdicts are stored
 *     as SHA-256 hashes), but what you approve takes effect at once.
 *   - The runbook opens at config.runbookOpensAt. Each step takes
 *     config.runbookStepMinutes; once it's running it can't be changed.
 *   - A deploy that breaks business traffic gets a complaint
 *     config.complaintDelayMinutes later. Whatever is still broken at 6 AM
 *     costs xp.serviceBroken each; nothing broken earns xp.servicesAllUp.
 *
 * Security note: every string reaches the page through textContent.
 */

import { getNightBest, saveNightResult } from "./storage.js";
import { play } from "./sound.js";
import { $, el, tag, formatClock, plural, signed } from "./ui.js";
import { setPauseCover } from "./pausecover.js";
import { sha256Hex } from "./answers.js";
import { rankFor } from "./ranks.js";
import { showScreen, isScreenVisible } from "./screens.js";
import { nightIntro, shiftOver, page, clearPager, glitch, burst } from "./fx.js";
import { motionOK } from "./settings.js";
import { placeCall, isOnCall } from "./phone.js";
import { registerCall, noteHeard } from "./calls.js";
import { createBoard } from "./lockdown/board.js";
import * as map from "./lockdown/netmap.js";
import { checkFirewallFlows, checkDnsLookups, dnsLogging, hostState, runAttempt, ruleText, evaluateFirewall } from "./lockdown/policy.js";

const NIGHT = 4;
const DATA_URL = "data/night4.json";
const SPEEDS = [1, 2, 4];

let exitToMenu = () => {};
let boards = {};

const state = {
  data: null,
  config: null,
  fwCards: new Map(),
  dnsCards: new Map(),
  stepCards: new Map(),
  rightRunbook: [], // resolved from the hashes at load
  minutes: 0,
  acc: 0,
  last: 0,
  ticker: 0,
  running: false,
  paused: false,
  speed: 1,
  fw: { draft: [], live: [] },
  dns: { draft: [], live: [] },
  extraAllowed: [],
  runbook: { order: [], startedAt: null, done: 0 },
  attempts: new Map(), // id -> { at, spread, paths, stopAt }
  scheduled: [], // conditional attempts: { id, at }
  requests: new Map(), // id -> { arrivedAt, verdict, right }
  call: null, // { choice, grade: right|ok|wrong }
  callStarted: false,
  complaints: new Map(), // flow id -> { dueAt } | { sent: true }
  compromised: new Set(),
  warned: new Set(),
  paged: new Set(),
  over: false,
  xp: 0,
};

/* ---------- Derived values ---------- */

const shiftMinutes = () => (state.config.shiftEndHour - state.config.shiftStartHour) * 60;
const minutesLeft = () => Math.max(0, shiftMinutes() - state.minutes);
const clock = (m = state.minutes) => formatClock(state.config.shiftStartHour * 60 + m);
const realMinutes = () => Math.round((shiftMinutes() * state.config.msPerGameMinute) / 60000);
const scheduledAttempts = () => state.data.attempts.filter((a) => !a.conditional);

function maxPossibleXp() {
  const { xp } = state.config;
  return scheduledAttempts().length * xp.attemptBlocked + state.data.requests.length * xp.requestRight + xp.callRight + xp.runbookPerfect + xp.servicesAllUp;
}

/** XP you can see during the shift: the attempts. Everything else is graded at 6 AM. */
function attemptXp() {
  const { xp } = state.config;
  let total = 0;
  for (const r of state.attempts.values()) total += r.spread ? xp.attemptSpread : r.conditional ? 0 : xp.attemptBlocked;
  return total;
}

function liveWorld() {
  return {
    rules: state.fw.live.map((id) => state.fwCards.get(id)),
    dnsCards: state.dns.live.map((id) => state.dnsCards.get(id)),
    extraAllowed: state.extraAllowed,
    host: hostState(finishedSteps()),
  };
}

function finishedSteps() {
  return state.runbook.order.slice(0, state.runbook.done).map((id) => state.stepCards.get(id));
}

/* ---------- HUD ---------- */

function updateHud({ bump = false } = {}) {
  const total = scheduledAttempts().length;
  const stopped = [...state.attempts.values()].filter((r) => !r.conditional && !r.spread).length;
  const seen = [...state.attempts.values()].filter((r) => !r.conditional).length;
  $("hud-clock").textContent = clock();
  $("hud-progress-text").textContent = `${stopped} of ${seen} attacks stopped`;
  const bar = $("hud-progress");
  bar.setAttribute("aria-label", "Shift time used");
  bar.setAttribute("aria-valuemax", String(shiftMinutes()));
  bar.setAttribute("aria-valuenow", String(state.minutes));
  $("hud-progress-fill").style.width = `${(state.minutes / shiftMinutes()) * 100}%`;
  const xpNode = $("hud-xp");
  const xp = state.over ? state.xp : attemptXp();
  xpNode.textContent = String(xp);
  $("hud-rank").textContent = rankFor(xp, maxPossibleXp(), state.config.ranks);
  if (bump) {
    xpNode.classList.remove("xp-bump");
    void xpNode.offsetWidth;
    xpNode.classList.add("xp-bump");
  }
  $("n4-clock").textContent = clock();
  $("n4-left").textContent = state.over ? "Shift over" : `${plural(minutesLeft(), "minute")} left · ${total - seen} of ${total} attempts still to come`;
  updateClockState();
}

function updateClockState() {
  const label = state.over ? "Stopped" : isOnCall() ? "On a call" : state.paused ? "Paused" : document.hidden ? "Paused (tab hidden)" : "Running";
  $("n4-run-state").textContent = label;
  $("n4-run-state").className = `n4-run tag tag-${label === "Running" ? "ok" : "amber"}`;
  $("n4-pause").textContent = state.paused ? "Resume" : "Pause";
  $("n4-pause").setAttribute("aria-pressed", String(state.paused));
  $("n4-speed").textContent = `Speed ${state.speed}x`;
  setPauseCover($("screen-lockdown").querySelector(".window-body"), state.paused && !state.over);
}

/* ---------- Activity log and alerts ---------- */

function log(text, kind = "info") {
  const item = el("li", { className: `n4-log-item is-${kind}` }, [el("span", { className: "mono dim", text: `${clock()} ` }), text]);
  $("n4-log").prepend(item);
  $("n4-log-empty").hidden = true;
  if (kind === "breach" || kind === "blocked") $("n4-tab-log-count").textContent = String($("n4-log").children.length);
}

function banner(title, text, kind) {
  const node = $("n4-alert");
  $("n4-alert-title").textContent = title;
  $("n4-alert-text").textContent = text;
  node.className = `n4-alert is-${kind}`;
  node.hidden = false;
  if (motionOK()) {
    node.classList.remove("is-new");
    void node.offsetWidth;
    node.classList.add("is-new");
  }
}

/* ---------- The clock ---------- */

function startClock() {
  stopClock();
  state.running = true;
  state.last = performance.now();
  state.acc = 0;
  state.ticker = setInterval(tick, 100);
  map.startTraffic(trafficBlocked);
  updateClockState();
}

function stopClock() {
  clearInterval(state.ticker);
  state.ticker = 0;
  state.running = false;
  map.stopTraffic();
}

function clockHeld() {
  return state.paused || isOnCall() || document.hidden || $("n4-help-dialog").open;
}

function tick() {
  if (!isScreenVisible("lockdown") || state.over) {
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

/** One game minute passes. Order matters: finished cleanup steps count before an attempt in the same minute. */
function advanceMinute() {
  state.minutes += 1;
  runbookProgress();
  deliverRequests();
  pagerBeats();
  complaintsDue();
  fireAttempts();
  callDue();
  clockWarnings();
  if (state.minutes === state.config.runbookOpensAt) {
    log("The cleanup runbook for kl-rpt-01 is open. Line up the steps and press Run.", "info");
    page({ from: "Change console", time: clock(), text: "Runbook unlocked: the route export is done, so kl-rpt-01 can come down for cleanup." });
    renderRunbook();
  }
  updateHud();
  if (minutesLeft() === 0) endShift();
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

/** While kl-rpt-01 is isolated or off, its normal traffic stops on the map too. */
function trafficBlocked(route) {
  const host = hostState(finishedSteps());
  return route.includes("rpt") && (host.isolated || !host.powered);
}

/* ---------- Boards: firewall, DNS, runbook ---------- */

function sameList(a, b) {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

function fwCardView(card) {
  return el("div", { className: "fw-card" }, [
    el("p", { className: "bcard-title" }, [
      el("span", { className: `fw-action is-${card.action}`, text: card.action === "allow" ? "ALLOW" : "DENY" }),
      el("span", { className: "mono", text: ` ${card.name}` }),
    ]),
    el("p", { className: "bcard-rule mono", text: ruleText(card).replace(/^(ALLOW|DENY) /, "") }),
    el("p", { className: "bcard-note", text: card.note }),
  ]);
}

function dnsCardView(card) {
  return el("div", { className: "dns-card" }, [el("p", { className: "bcard-title", text: card.name }), el("p", { className: "bcard-note", text: card.note })]);
}

function stepCardView(card, where) {
  const i = state.runbook.order.indexOf(card.id);
  let status = "";
  if (state.runbook.startedAt !== null && where === "list") {
    status = i < state.runbook.done ? "Done" : i === state.runbook.done ? "Running" : "Queued";
  }
  return el("div", { className: "rb-card" }, [
    el("p", { className: "bcard-title" }, [card.label, status ? el("span", { className: `rb-status is-${status.toLowerCase()}`, text: ` ${status}` }) : ""]),
    el("p", { className: "bcard-note", text: card.detail }),
  ]);
}

function announce(text) {
  $("n4-board-live").textContent = text;
}

function renderDraftState(kind) {
  const s = state[kind];
  const changed = !sameList(s.draft, s.live);
  const node = $(`n4-${kind}-state`);
  node.replaceChildren(changed ? tag("Draft not deployed", "amber") : tag("Draft matches what's live", "ok"));
  $(`n4-${kind}-deploy`).disabled = !changed || state.over;
  $(`n4-${kind}-revert`).disabled = !changed || state.over;
  $(`n4-tab-${kind}`).classList.toggle("has-draft", changed);
}

function deploy(kind) {
  if (state.over) return;
  const s = state[kind];
  if (sameList(s.draft, s.live)) return;
  s.live = s.draft.slice();
  play("deploy");
  map.deployPulse(kind === "fw" ? "fw" : "dns");
  const what = kind === "fw" ? `kl-fw-01: ${plural(s.live.length, "rule")} live` : `ns1: ${plural(s.live.length, "card")} enforced`;
  log(`Deployed ${what}.`, "deploy");
  announce(`Deployed. ${what}.`);
  renderDraftState(kind);
  scheduleComplaints();
}

function revert(kind) {
  const s = state[kind];
  s.draft = s.live.slice();
  boards[kind].set(s.draft);
  renderDraftState(kind);
  announce("Draft set back to what's live.");
}

/** Run the draft against known good and bad traffic. Free, and changes nothing. */
function testDraft(kind) {
  const rows =
    kind === "fw"
      ? checkFirewallFlows(state.fw.draft.map((id) => state.fwCards.get(id)), state.data.firewall.flows).map((r) => ({
          ...r,
          want: r.expect === "allow" ? "Should pass" : "Should be blocked",
          got: r.result === "allow" ? `Passes (${r.rule})` : r.implicit ? "Blocked (implicit deny)" : `Blocked (${r.rule})`,
        }))
      : checkDnsLookups(state.dns.draft.map((id) => state.dnsCards.get(id)), state.data.dns.lookups, state.extraAllowed).map((r) => ({
          ...r,
          want: r.expect === "resolve" ? "Should resolve" : "Should be stopped",
          got: r.answer === "resolved" ? `Resolves (${r.by})` : r.answer === "sinkholed" ? `Sinkholed (${r.by})` : `Refused (${r.by})`,
        }));
  const failing = rows.filter((r) => !r.ok).length;
  const extra = kind === "dns" && !dnsLogging(state.dns.draft.map((id) => state.dnsCards.get(id))) ? " Query logging is off in this draft." : "";
  $(`n4-${kind}-summary`).textContent = failing ? `${plural(failing, "check")} of ${rows.length} failed.${extra}` : `All ${rows.length} checks pass.${extra}`;
  $(`n4-${kind}-results`).replaceChildren(
    ...rows.map((r) =>
      el("tr", { className: r.ok ? "is-pass" : "is-fail" }, [
        el("td", {}, [tag(r.ok ? "Pass" : "Fail", r.ok ? "ok" : "fail")]),
        el("td", {}, [el("span", { text: r.label }), el("span", { className: "mono dim small", text: kind === "fw" ? ` ${r.src} → ${r.dst} ${r.proto}/${r.port}` : ` ${r.client} asks for ${r.name} (${r.qtype})` })]),
        el("td", { text: r.want }),
        el("td", { className: "mono", text: r.got }),
      ]),
    ),
  );
  $(`n4-${kind}-test-out`).hidden = false;
  play(failing ? "unflag" : "correct");
}

function renderExtraAllowed() {
  const box = $("n4-dns-extra");
  box.hidden = state.extraAllowed.length === 0;
  $("n4-dns-extra-list").replaceChildren(
    ...state.extraAllowed.map((domain) => {
      const b = el("button", { className: "btn btn-small", text: "Remove", attrs: { type: "button", "aria-label": `Remove ${domain} from the allowlists` } });
      b.addEventListener("click", () => {
        state.extraAllowed = state.extraAllowed.filter((d) => d !== domain);
        log(`Removed ${domain} from ns1's allowlists.`, "deploy");
        map.deployPulse("dns");
        renderExtraAllowed();
      });
      return el("li", {}, [el("span", { className: "mono", text: `*.${domain} ` }), b]);
    }),
  );
}

/* ---------- Runbook ---------- */

function renderRunbook() {
  const { runbookOpensAt, runbookStepMinutes } = state.config;
  const rb = state.runbook;
  const open = state.minutes >= runbookOpensAt;
  const button = $("n4-rb-run");
  button.disabled = state.over || !open || rb.startedAt !== null || boards.rb.get().length === 0;
  let text;
  if (rb.startedAt !== null) {
    text = rb.done >= rb.order.length ? `Finished at ${clock(rb.startedAt + rb.order.length * runbookStepMinutes)}.` : `Running since ${clock(rb.startedAt)}. Step ${rb.done + 1} of ${rb.order.length} ends at ${clock(rb.startedAt + (rb.done + 1) * runbookStepMinutes)}.`;
  } else if (!open) text = `Opens at ${clock(runbookOpensAt)}. You can line up the steps now.`;
  else text = `Open. Each step takes ${runbookStepMinutes} minutes, and the order can't change once it runs.`;
  $("n4-rb-state").textContent = text;
  boards.rb.redraw();
}

function runRunbook() {
  const rb = state.runbook;
  if (state.over || rb.startedAt !== null || state.minutes < state.config.runbookOpensAt) return;
  const order = boards.rb.get();
  if (!order.length) return;
  rb.order = order;
  rb.startedAt = state.minutes;
  rb.done = 0;
  boards.rb.setLocked(true);
  play("deploy");
  log(`Runbook started: ${plural(order.length, "step")}, done by ${clock(rb.startedAt + order.length * state.config.runbookStepMinutes)}.`, "deploy");
  renderRunbook();
}

function runbookProgress() {
  const rb = state.runbook;
  if (rb.startedAt === null) return;
  const due = Math.min(rb.order.length, Math.floor((state.minutes - rb.startedAt) / state.config.runbookStepMinutes));
  while (rb.done < due) {
    const step = state.stepCards.get(rb.order[rb.done]);
    rb.done += 1;
    const host = hostState(finishedSteps());
    log(`Runbook: ${step.label}. Done.`, "deploy");
    map.setIsolated("rpt", host.isolated);
    map.setPowered("rpt", host.powered);
    map.setMfa(host.mfa);
    if (!host.implant && state.compromised.has("rpt")) {
      state.compromised.delete("rpt");
      map.setCompromised("rpt", false);
    }
    if (host.implant && step.effect?.restoreInfected) {
      log("kl-rpt-01 is back up, from a backup that already had the implant in it.", "breach");
    }
    renderRunbook();
  }
}

/* ---------- Attempts ---------- */

function attemptsDue() {
  const due = state.data.attempts.filter((a) => !a.conditional && a.at === state.minutes);
  for (const s of state.scheduled) if (s.at === state.minutes) due.push({ ...state.data.attempts.find((a) => a.id === s.id), at: s.at });
  return due;
}

/** Where a blocked path stopped on the map. */
function stopPoint(path, why) {
  if (/quarantine|powered off|implant/.test(why)) return path.route[0] === "rpt" ? "rpt" : path.route.at(-1);
  if (path.type === "dns") return /firewall/.test(why) ? "fw" : "dns";
  if (path.type === "login") return "vpn";
  return "fw";
}

function fireAttempts() {
  for (const attempt of attemptsDue()) {
    if (state.attempts.has(attempt.id)) continue;
    const result = runAttempt(attempt, liveWorld());
    const record = { at: state.minutes, spread: result.spread, paths: result.paths, conditional: Boolean(attempt.conditional) };
    state.attempts.set(attempt.id, record);
    const lead = attempt.paths[0];
    if (result.spread) {
      for (const id of attempt.spreadTo) {
        state.compromised.add(id);
      }
      play("breach");
      glitch({ ms: 900 });
      banner(`Breach: ${attempt.title}`, attempt.spreadText, "breach");
      log(`${attempt.title}: got through. ${attempt.spreadText}`, "breach");
      const winner = attempt.paths.find((p, i) => result.paths[i].works) ?? lead;
      map.attack(winner.route).then(() => attempt.spreadTo.forEach((id) => map.setCompromised(id, true)));
    } else {
      play("blocked");
      banner(`Stopped: ${attempt.title}`, attempt.blockedText, "blocked");
      log(`${attempt.title}: stopped. ${attempt.blockedText}`, "blocked");
      map.attack(lead.route, { stopAt: stopPoint(lead, result.paths[0].why) });
    }
    updateHud({ bump: true });
  }
}

/* ---------- Complaints ---------- */

function brokenBusiness() {
  const fw = checkFirewallFlows(state.fw.live.map((id) => state.fwCards.get(id)), state.data.firewall.flows);
  const dns = checkDnsLookups(state.dns.live.map((id) => state.dnsCards.get(id)), state.data.dns.lookups, state.extraAllowed);
  return [...fw, ...dns].filter((r) => r.kind === "business" && !r.ok);
}

function scheduleComplaints() {
  const broken = new Set(brokenBusiness().map((r) => r.id));
  for (const [id, c] of state.complaints) if (!broken.has(id)) state.complaints.delete(id); // fixed: a new break complains again
  for (const id of broken) if (!state.complaints.has(id)) state.complaints.set(id, { dueAt: state.minutes + state.config.complaintDelayMinutes });
}

function complaintsDue() {
  const broken = new Map(brokenBusiness().map((r) => [r.id, r]));
  for (const [id, c] of state.complaints) {
    if (c.sent || c.dueAt !== state.minutes) continue;
    const row = broken.get(id);
    if (!row) {
      state.complaints.delete(id);
      continue;
    }
    c.sent = true;
    page({ from: row.owner, time: clock(), text: row.complaint });
    log(`Complaint from ${row.owner}: ${row.complaint}`, "warn");
  }
}

/* ---------- Requests ---------- */

function deliverRequests() {
  for (const r of state.data.requests) {
    if (r.at !== state.minutes || state.requests.has(r.id)) continue;
    state.requests.set(r.id, { arrivedAt: state.minutes, verdict: null, right: null });
    page({ from: r.from.name, time: clock(), text: `New request: ${r.subject}` });
    log(`Request from ${r.from.name}: ${r.subject}`, "info");
    renderRequests();
  }
}

function renderRequests() {
  const items = state.data.requests
    .filter((r) => state.requests.has(r.id))
    .map((r) => {
      const rec = state.requests.get(r.id);
      const status = rec.verdict ? tag(rec.verdict === "approve" ? "Approved" : "Denied", "muted") : tag("Waiting on you", "amber");
      const open = el("button", { className: "btn btn-small", text: rec.verdict ? "View" : "Open", attrs: { type: "button", "aria-label": `${rec.verdict ? "View" : "Open"} request: ${r.subject}` } });
      open.addEventListener("click", () => openRequest(r.id));
      return el("li", { className: `req-item${rec.verdict ? "" : " is-open"}` }, [
        el("p", { className: "req-head" }, [status, el("span", { className: "mono dim", text: ` ${clock(rec.arrivedAt)}` })]),
        el("p", { className: "req-from" }, [el("strong", { text: r.from.name }), el("span", { className: "mono dim small", text: ` <${r.from.address}>` })]),
        el("p", { className: "req-subject", text: r.subject }),
        open,
      ]);
    });
  $("n4-req-list").replaceChildren(...items);
  $("n4-req-empty").hidden = items.length > 0;
  const waiting = [...state.requests.values()].filter((r) => !r.verdict).length;
  $("n4-tab-req-count").textContent = waiting ? `${waiting} new` : String(state.requests.size);
  $("n4-tab-req").classList.toggle("has-new", waiting > 0);
}

let openRequestId = null;

function openRequest(id) {
  const r = state.data.requests.find((x) => x.id === id);
  const rec = state.requests.get(id);
  openRequestId = id;
  $("n4-req-subject").textContent = r.subject;
  $("n4-req-from").textContent = `${r.from.name} <${r.from.address}>`;
  $("n4-req-title").textContent = r.from.title ?? "";
  $("n4-req-to").textContent = r.to;
  $("n4-req-received").textContent = r.received;
  $("n4-req-ticket").textContent = r.ticket ?? "None given";
  $("n4-req-body").replaceChildren(...r.body.map((text) => el("p", { text })));
  const thread = $("n4-req-thread");
  thread.hidden = !r.thread?.length;
  $("n4-req-thread-list").replaceChildren(
    ...(r.thread ?? []).map((m) => el("li", { className: "req-quoted" }, [el("p", { className: "mono dim small", text: `${m.from} · ${m.received}` }), ...m.body.map((text) => el("p", { text }))])),
  );
  $("n4-req-approve").textContent = r.approveLabel;
  $("n4-req-deny").textContent = r.denyLabel;
  const decided = Boolean(rec.verdict);
  $("n4-req-actions").hidden = decided || state.over;
  $("n4-req-decided").hidden = !decided;
  $("n4-req-decided").textContent = decided ? `You ${rec.verdict === "approve" ? "approved" : "denied"} this at ${clock(rec.decidedAt)}. Graded in the end of shift report.` : "";
  $("n4-req-dialog").showModal();
  (decided ? $("n4-req-close") : $("n4-req-deny")).focus();
}

async function decideRequest(verdict) {
  const id = openRequestId;
  const r = state.data.requests.find((x) => x.id === id);
  const rec = state.requests.get(id);
  if (!r || !rec || rec.verdict || state.over) return;
  rec.verdict = verdict;
  rec.decidedAt = state.minutes;
  rec.right = (await sha256Hex(`${id}|${verdict}`)) === r.verdictHash;
  $("n4-req-dialog").close();
  play("flag");
  log(`You ${verdict === "approve" ? "approved" : "denied"}: ${r.subject}`, "info");
  if (verdict === "approve") applyEffect(r.onApprove, r.from.name);
  renderRequests();
}

/** What an approval (or a yes on the phone) changes, right away. */
function applyEffect(effect, who) {
  if (!effect) return;
  for (const id of effect.fwInsert ?? []) {
    if (state.fw.live.includes(id)) continue;
    state.fw.live.unshift(id);
    state.fw.draft = [id, ...state.fw.draft.filter((x) => x !== id)];
    const card = state.fwCards.get(id);
    log(`Rule ${card.name} added to the top of kl-fw-01 and deployed (${ruleText(card)}), for ${who}.`, "deploy");
  }
  if (effect.fwInsert?.length) {
    boards.fw.set(state.fw.draft);
    renderDraftState("fw");
    map.deployPulse("fw");
    play("deploy");
  }
  if (effect.dnsAllow && !state.extraAllowed.includes(effect.dnsAllow)) {
    state.extraAllowed.push(effect.dnsAllow);
    log(`ns1 now lets every allowlist look up *.${effect.dnsAllow}, for ${who}.`, "deploy");
    map.deployPulse("dns");
    renderExtraAllowed();
  }
  if (effect.triggers) {
    const attempt = state.data.attempts.find((a) => a.id === effect.triggers);
    if (attempt && !state.scheduled.some((s) => s.id === attempt.id)) state.scheduled.push({ id: attempt.id, at: state.minutes + attempt.delay });
  }
  scheduleComplaints();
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
  const outcome = vish.outcomes[choice];
  const said = { add: "You added the rule while the caller waited.", callback: "You said you'd call back on the directory number.", refuse: "You refused and hung up.", ignore: result.answered ? "You hung up before deciding." : "You let it ring." }[choice] ?? "";
  log(`Phone call from "${vish.caller}": ${said}`, "info");
  if (outcome?.effect) applyEffect(outcome.effect, `the caller on ${vish.number}`);
  if (outcome?.then && state.data.calls[outcome.then]) {
    await placeCall(state.data.calls[outcome.then]);
    log(`You called the service desk on ${state.data.calls[outcome.then].number}. Nobody there made that request.`, "info");
  }
  updateClockState();
}

/* ---------- End of shift ---------- */

function endShift() {
  if (state.over) return;
  state.over = true;
  stopClock();
  for (const id of ["n4-req-dialog", "n4-help-dialog"]) if ($(id).open) $(id).close();
  renderReport();
}

function gradeRunbook() {
  const { xp } = state.config;
  const ran = state.runbook.order.slice(0, state.runbook.done);
  const right = state.rightRunbook;
  let inPlace = 0;
  let decoys = 0;
  ran.forEach((id, i) => {
    if (!right.includes(id)) decoys += 1;
    else if (right[i] === id) inPlace += 1;
  });
  const perfect = ran.length === right.length && ran.every((id, i) => id === right[i]);
  return { xp: (perfect ? xp.runbookPerfect : inPlace * xp.runbookStepInPlace) + decoys * xp.runbookDecoy, inPlace, decoys, perfect, ran };
}

function renderReport() {
  const { xp } = state.config;
  const { debrief, briefing } = state.data;

  const attempts = attemptXp();
  let requests = 0;
  for (const r of state.data.requests) {
    const rec = state.requests.get(r.id);
    requests += rec?.right ? xp.requestRight : xp.requestWrong;
  }
  const callGrade = state.call?.grade ?? "ok";
  const call = callGrade === "right" ? xp.callRight : callGrade === "ok" ? xp.callOk : xp.callWrong;
  const runbook = gradeRunbook();
  const broken = brokenBusiness();
  const services = broken.length ? broken.length * xp.serviceBroken : xp.servicesAllUp;
  state.xp = attempts + requests + call + runbook.xp + services;
  const rank = rankFor(state.xp, maxPossibleXp(), state.config.ranks);

  const stopped = scheduledAttempts().filter((a) => state.attempts.get(a.id) && !state.attempts.get(a.id).spread).length;
  const total = scheduledAttempts().length;
  $("n4-results-report-id").textContent = `${briefing.caseId}-N${NIGHT}`;
  $("n4-results-filed").textContent = `Shift ended ${clock(shiftMinutes())} · Case ${briefing.caseId}`;
  $("n4-results-title").textContent = stopped === total && !broken.length ? "Locked down." : stopped >= Math.ceil(total / 2) ? "Mostly locked down." : "The attacker had a good night.";
  $("n4-results-rank").textContent = rank;

  const rightRequests = [...state.requests.values()].filter((r) => r.right).length;
  const stats = [
    ["Attacks stopped", `${stopped} / ${total}`],
    ["Requests called right", `${rightRequests} / ${state.data.requests.length}`],
    ["Phone call", { right: "Verified", ok: "Didn't fall for it", wrong: "Fell for it" }[callGrade]],
    ["Runbook steps in the right place", `${runbook.inPlace} / ${state.rightRunbook.length}`],
    ["Services broken at 6 AM", String(broken.length)],
    ["Attack XP", signed(attempts)],
    ["Request XP", signed(requests)],
    ["Call XP", signed(call)],
    ["Runbook XP", signed(runbook.xp)],
    ["Services XP", signed(services)],
    ["Final XP", String(state.xp)],
  ];
  $("n4-results-stats").replaceChildren(...stats.flatMap(([label, value]) => [el("dt", { text: label }), el("dd", { text: value })]));

  const { best, isNewBest } = saveNightResult(NIGHT, { xp: state.xp, rank });
  $("n4-results-best").textContent = isNewBest ? "New personal best. Saved to your file." : `Your best on file: ${best.bestXp} XP, ${best.bestRank}`;

  renderAttackReview();
  renderRequestReview(callGrade);
  renderRunbookReview(runbook);
  renderServicesReview(broken);
  $("n4-recs").replaceChildren(...debrief.recommendations.map((text) => el("li", { text })));
  $("n4-next").textContent = debrief.nextNight;

  updateHud();
  play("clockOut");
  showScreen("n4-results");
  shiftOver({ night: NIGHT, shiftDate: state.data.shiftDate });
  $("n4-results-title").setAttribute("tabindex", "-1");
  $("n4-results-title").focus({ preventScroll: true });
}

function reviewItem({ pass, status, head, title, lines }) {
  return el("li", { className: `review-item${pass ? " is-pass" : ""}` }, [
    el("div", { className: "review-head" }, [status, ...head.map((text) => el("span", { text }))]),
    el("div", { className: "review-body" }, [el("h3", { text: title }), ...lines.filter(Boolean)]),
  ]);
}

function renderAttackReview() {
  const { xp } = state.config;
  const rows = state.data.attempts
    .filter((a) => !a.conditional || state.attempts.has(a.id))
    .map((a) => {
      const rec = state.attempts.get(a.id);
      const when = rec ? clock(rec.at) : clock(a.at);
      let status;
      let points = 0;
      if (!rec) status = tag("Didn't happen", "muted");
      else if (rec.spread) {
        status = tag("Got through", "fail");
        points = xp.attemptSpread;
      } else {
        status = tag("Stopped", "ok");
        points = a.conditional ? 0 : xp.attemptBlocked;
      }
      return reviewItem({
        pass: rec && !rec.spread,
        status,
        head: [when, `from ${a.from}`, `${signed(points)} XP`],
        title: a.title,
        lines: [
          el("p", { className: "review-prompt", text: a.summary }),
          rec ? el("p", { className: `review-answer ${rec.spread ? "is-fail" : "is-pass"}`, text: rec.paths.map((p) => `${p.label}: ${p.works ? "worked" : "stopped"}, because ${p.why}.`).join(" ") }) : null,
          el("p", { className: "review-why", text: a.explanation }),
        ],
      });
    });
  $("n4-attack-review").replaceChildren(...rows);
}

function renderRequestReview(callGrade) {
  const { xp } = state.config;
  const items = state.data.requests.map((r) => {
    const rec = state.requests.get(r.id);
    const decided = rec?.verdict;
    const right = rec?.right === true;
    const status = !decided ? tag("Left unanswered", "fail") : right ? tag("Right call", "ok") : tag("Wrong call", "fail");
    const line = !decided ? "You didn't answer it. An unanswered request counts as a wrong call." : `You ${decided === "approve" ? "approved" : "denied"} it.`;
    return reviewItem({
      pass: right,
      status,
      head: [`${r.from.name} <${r.from.address}>`, `${signed(right ? xp.requestRight : xp.requestWrong)} XP`],
      title: r.subject,
      lines: [el("p", { className: `review-answer ${right ? "is-pass" : "is-fail"}`, text: line }), el("p", { className: "review-why", text: r.explanation })],
    });
  });
  const vish = state.data.calls.vish;
  const said = { add: "You added the rule while he waited.", callback: "You called the service desk back on the directory number.", refuse: "You refused and hung up.", ignore: "You didn't act on it." }[state.call?.choice ?? "ignore"];
  items.push(
    reviewItem({
      pass: callGrade === "right",
      status: callGrade === "right" ? tag("Verified", "ok") : callGrade === "ok" ? tag("Safe, not verified", "amber") : tag("Fell for it", "fail"),
      head: [`Phone, ${vish.lcd}`, `${signed(callGrade === "right" ? xp.callRight : callGrade === "ok" ? xp.callOk : xp.callWrong)} XP`],
      title: "The service desk call about the fuel portal",
      lines: [el("p", { className: `review-answer ${callGrade === "wrong" ? "is-fail" : "is-pass"}`, text: said }), el("p", { className: "review-why", text: vish.explanation })],
    }),
  );
  $("n4-request-review").replaceChildren(...items);
}

function renderRunbookReview(grade) {
  const steps = state.rightRunbook.map((id, i) => {
    const card = state.stepCards.get(id);
    const ranAt = grade.ran.indexOf(id);
    const ok = ranAt === i;
    return el("li", { className: `rb-review${ok ? " is-pass" : ""}` }, [
      tag(ok ? "In place" : ranAt < 0 ? "Not run" : `You ran it ${ordinal(ranAt + 1)}`, ok ? "ok" : "fail"),
      el("span", { text: ` ${i + 1}. ${card.label}` }),
    ]);
  });
  const decoys = grade.ran.filter((id) => !state.rightRunbook.includes(id)).map((id) => state.stepCards.get(id));
  const host = hostState(finishedSteps());
  const notes = [];
  if (state.runbook.startedAt === null) notes.push("The runbook never ran. kl-rpt-01 kept its implant until morning.");
  else notes.push(`Started at ${clock(state.runbook.startedAt)}${state.runbook.startedAt > state.config.runbookOpensAt ? `, ${plural(state.runbook.startedAt - state.config.runbookOpensAt, "minute")} after it opened` : ", the minute it opened"}.`);
  if (host.evidenceLost) notes.push("Evidence was destroyed before an image was captured. Legal has less to work with.");
  else if (host.evidence) notes.push("Memory and disk were captured before anything changed. Legal has what it needs.");
  if (host.implant && state.runbook.startedAt !== null) notes.push("kl-rpt-01 still had the implant at 6 AM.");
  for (const d of decoys) notes.push(`"${d.label}" isn't part of the runbook. ${d.why ?? ""}`.trim());
  $("n4-runbook-review").replaceChildren(...steps);
  $("n4-runbook-notes").replaceChildren(...notes.map((text) => el("li", { text })));
  $("n4-runbook-summary").textContent = grade.perfect ? "Perfect order: contain, preserve, eradicate, recover, then harden." : "The right order is contain, preserve the evidence, eradicate, recover, then harden.";
}

function renderServicesReview(broken) {
  const rows = [...state.data.firewall.flows, ...state.data.dns.lookups].filter((r) => r.kind === "business");
  const bad = new Set(broken.map((b) => b.id));
  $("n4-services-review").replaceChildren(
    ...rows.map((r) => el("li", { className: bad.has(r.id) ? "is-fail" : "is-pass" }, [tag(bad.has(r.id) ? "Broken" : "Working", bad.has(r.id) ? "fail" : "ok"), el("span", { text: ` ${r.label}` })])),
  );
  $("n4-services-summary").textContent = broken.length ? `${plural(broken.length, "service")} still broken when the day crew came in.` : "Every business service was working at 6 AM.";
}

function ordinal(n) {
  return ["first", "second", "third", "fourth", "fifth", "sixth"][n - 1] ?? `#${n}`;
}

/* ---------- Handoff and starting the shift ---------- */

function briefingParagraphs() {
  return state.data.briefing.paragraphs.map((p) => p.replace("{realMinutes}", String(realMinutes())));
}

function renderBriefing() {
  const { briefing, title } = state.data;
  const { shiftStartHour, shiftEndHour } = state.config;
  $("n4-briefing-title").textContent = title;
  $("n4-briefing-ticket").textContent = briefing.caseId;
  $("n4-ticket-field").textContent = briefing.caseId;
  $("n4-briefing-from").textContent = briefing.from;
  $("n4-briefing-console").textContent = briefing.console;
  $("n4-briefing-shift").textContent = `${formatClock(shiftStartHour * 60)} to ${formatClock(shiftEndHour * 60)}`;
  $("n4-briefing-priority").textContent = briefing.priority;
  $("n4-briefing-time").textContent = `Real time: about ${realMinutes()} minutes for the whole shift`;
  $("n4-briefing-body").replaceChildren(...briefingParagraphs().map((text) => el("p", { text })));
  const best = getNightBest(NIGHT);
  $("n4-briefing-best").hidden = !best;
  $("n4-briefing-best").textContent = best ? `Your best on file: ${best.bestXp} XP, ${best.bestRank}` : "";
  $("n4-help-title").textContent = `Case ${briefing.caseId}: handoff`;
  $("n4-help-from").textContent = `From ${briefing.from}`;
  $("n4-help-body").replaceChildren(...briefingParagraphs().map((text) => el("p", { text })));
  const lists = document.querySelectorAll("#screen-n4-briefing .legend, #screen-n4-briefing .legend-title");
  $("n4-help-legend").replaceChildren(...[...lists].map((node) => node.cloneNode(true)));
}

export function openBriefing() {
  renderBriefing();
  showScreen("n4-briefing");
  $("n4-start-btn").focus({ preventScroll: true });
}

function resetState() {
  stopClock();
  Object.assign(state, {
    minutes: 0,
    acc: 0,
    paused: false,
    fw: { draft: state.data.firewall.start.slice(), live: state.data.firewall.start.slice() },
    dns: { draft: state.data.dns.start.slice(), live: state.data.dns.start.slice() },
    extraAllowed: [],
    runbook: { order: [], startedAt: null, done: 0 },
    attempts: new Map(),
    scheduled: [],
    requests: new Map(),
    call: null,
    callStarted: false,
    complaints: new Map(),
    compromised: new Set(),
    warned: new Set(),
    paged: new Set(),
    over: false,
    xp: 0,
  });
}

async function startShift() {
  resetState();
  clearPager();
  map.resetMap();
  boards.fw.set(state.fw.draft);
  boards.dns.set(state.dns.draft);
  boards.rb.set([]);
  boards.rb.setLocked(false);
  for (const kind of ["fw", "dns"]) {
    renderDraftState(kind);
    $(`n4-${kind}-test-out`).hidden = true;
  }
  renderExtraAllowed();
  renderRunbook();
  renderRequests();
  $("n4-log").replaceChildren();
  $("n4-log-empty").hidden = false;
  $("n4-tab-log-count").textContent = "0";
  $("n4-alert").hidden = true;
  selectTab("fw");
  updateHud();
  showScreen("lockdown");
  await nightIntro({ night: NIGHT, title: state.data.title.replace(/^Night \d+: /, ""), shiftDate: state.data.shiftDate });
  if (!isScreenVisible("lockdown")) return;
  log("Shift started. Rhea is calling.", "info");
  await placeCall(state.data.calls.brief);
  noteHeard(state.data.calls.brief.id);
  if (!isScreenVisible("lockdown") || state.over) return;
  log("The clock is running. The attacker can try at any time.", "warn");
  startClock();
  $("n4-tab-fw").focus({ preventScroll: true });
}

/* ---------- Tabs ---------- */

const TABS = ["fw", "dns", "rb", "req", "log"];

function selectTab(name, { focus = false } = {}) {
  for (const tab of TABS) {
    const on = tab === name;
    const button = $(`n4-tab-${tab}`);
    button.setAttribute("aria-selected", String(on));
    button.tabIndex = on ? 0 : -1;
    $(`n4-panel-${tab}`).hidden = !on;
  }
  if (focus) $(`n4-tab-${name}`).focus();
}

function onTabKey(event) {
  const index = TABS.findIndex((t) => `n4-tab-${t}` === event.target.id);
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
  return isScreenVisible("lockdown") && !state.over;
}

export function openHelp() {
  if (!isScreenVisible("lockdown")) return;
  $("n4-help-dialog").showModal();
}

export function onProgressReset() {
  $("n4-briefing-best").hidden = true;
  $("n4-briefing-best").textContent = "";
  if (isScreenVisible("n4-results")) $("n4-results-best").textContent = "No saved best score on file.";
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
    Number.isFinite(c.runbookOpensAt) &&
    Number.isFinite(c.runbookStepMinutes) &&
    data.net &&
    Array.isArray(data.net.nodes) &&
    Array.isArray(data.firewall?.cards) &&
    Array.isArray(data.firewall?.start) &&
    Array.isArray(data.firewall?.flows) &&
    Array.isArray(data.dns?.cards) &&
    Array.isArray(data.dns?.lookups) &&
    Array.isArray(data.runbook) &&
    data.runbook.every((s) => typeof s.slotHash === "string") &&
    Array.isArray(data.attempts) &&
    Array.isArray(data.requests) &&
    data.requests.every((r) => typeof r.verdictHash === "string") &&
    data.calls?.brief &&
    data.calls?.vish &&
    data.debrief &&
    Array.isArray(data.debrief.recommendations);
  if (!ok) throw new Error("Night 4 data is malformed.");
  return data;
}

/** Work out the runbook's order from its hashes (the plain order isn't shipped in the data). */
async function resolveRunbook(steps, slots) {
  const order = [];
  for (let pos = 1; pos <= slots; pos++) {
    for (const s of steps) {
      if ((await sha256Hex(`runbook|${s.id}|${pos}`)) === s.slotHash) order[pos - 1] = s.id;
    }
  }
  return order.filter(Boolean);
}

function closeOnBackdrop(dialog) {
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) dialog.close();
  });
}

export function init({ onExit }) {
  exitToMenu = onExit;
  $("n4-start-btn").addEventListener("click", startShift);
  $("n4-briefing-back-btn").addEventListener("click", () => exitToMenu());
  $("n4-results-menu-btn").addEventListener("click", () => exitToMenu());
  $("n4-replay-btn").addEventListener("click", startShift);

  $("n4-pause").addEventListener("click", () => {
    state.paused = !state.paused;
    log(state.paused ? "Clock paused." : "Clock running again.", "info");
    updateClockState();
  });
  $("n4-speed").addEventListener("click", () => {
    state.speed = SPEEDS[(SPEEDS.indexOf(state.speed) + 1) % SPEEDS.length];
    updateClockState();
  });
  document.addEventListener("visibilitychange", () => {
    if (isShiftInProgress()) updateClockState();
  });

  for (const kind of ["fw", "dns"]) {
    $(`n4-${kind}-deploy`).addEventListener("click", () => deploy(kind));
    $(`n4-${kind}-revert`).addEventListener("click", () => revert(kind));
    $(`n4-${kind}-test`).addEventListener("click", () => testDraft(kind));
  }
  $("n4-rb-run").addEventListener("click", runRunbook);

  for (const tab of TABS) {
    $(`n4-tab-${tab}`).addEventListener("click", () => selectTab(tab));
    $(`n4-tab-${tab}`).addEventListener("keydown", onTabKey);
  }

  $("n4-req-approve").addEventListener("click", () => decideRequest("approve"));
  $("n4-req-deny").addEventListener("click", () => decideRequest("deny"));
  $("n4-req-later").addEventListener("click", () => $("n4-req-dialog").close());
  $("n4-req-close").addEventListener("click", () => $("n4-req-dialog").close());
  closeOnBackdrop($("n4-req-dialog"));
  $("n4-alert-dismiss").addEventListener("click", () => {
    $("n4-alert").hidden = true;
  });

  $("n4-help-close").addEventListener("click", () => $("n4-help-dialog").close());
  $("n4-help-call").addEventListener("click", () => {
    $("n4-help-dialog").close();
    placeCall(state.data.calls.brief, { replay: true });
  });
  closeOnBackdrop($("n4-help-dialog"));
}

/** Fetch and check Night 4's data and build the boards. Returns the data; throws if it can't load. */
export async function load() {
  const response = await fetch(DATA_URL, { headers: { Accept: "application/json" } });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  state.data = validateData(await response.json());
  state.config = state.data.config;
  state.fwCards = new Map(state.data.firewall.cards.map((c) => [c.id, { ...c, hidden: Boolean(c.injected), className: `is-${c.action}` }]));
  state.dnsCards = new Map(state.data.dns.cards.map((c) => [c.id, c]));
  state.stepCards = new Map(state.data.runbook.map((s) => [s.id, { ...s, name: s.label }]));
  state.rightRunbook = await resolveRunbook(state.data.runbook, state.config.runbookSlots);
  registerCall(state.data.calls.brief);

  boards = {
    fw: createBoard({
      list: $("n4-fw-list"),
      library: $("n4-fw-lib"),
      cards: state.fwCards,
      render: fwCardView,
      name: "rule",
      announce,
      onChange: (ids) => {
        state.fw.draft = ids;
        renderDraftState("fw");
      },
    }),
    dns: createBoard({
      list: $("n4-dns-list"),
      library: $("n4-dns-lib"),
      cards: state.dnsCards,
      render: dnsCardView,
      name: "card",
      announce,
      onChange: (ids) => {
        state.dns.draft = ids;
        renderDraftState("dns");
      },
    }),
    rb: createBoard({
      list: $("n4-rb-list"),
      library: $("n4-rb-lib"),
      cards: state.stepCards,
      render: stepCardView,
      name: "step",
      max: state.config.runbookSlots,
      announce,
      onChange: () => renderRunbook(),
    }),
  };
  map.buildMap($("n4-map"), state.data.net);
  state.fw = { draft: state.data.firewall.start.slice(), live: state.data.firewall.start.slice() };
  state.dns = { draft: state.data.dns.start.slice(), live: state.data.dns.start.slice() };
  boards.fw.set(state.fw.draft);
  boards.dns.set(state.dns.draft);
  renderBriefing();
  return state.data;
}

// Exposed for the scripted play-through test (test/night4-play.mjs); not used by the game.
export const _test = { state, advanceMinute, deploy, decideRequestFor: async (id, verdict) => {
  openRequestId = id;
  await decideRequest(verdict);
}, runRunbook, setBoard: (kind, ids) => {
  boards[kind].set(ids);
  if (kind !== "rb") {
    state[kind].draft = ids.slice();
    renderDraftState(kind);
  }
}, evaluateFirewall };
