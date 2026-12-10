/**
 * Night 3: the log hunt.
 *
 * Driven by data/night3.json: the weekend's logs, the clues, the alerts, the
 * case file, and every difficulty number come from there. The player
 * searches two days of firewall, proxy, and DNS logs in the SIEM console
 * (loghunt/logs.js), pins the lines that prove what happened, and works the
 * alerts that new detection rules drop on them as the clock moves.
 *
 *   - Each search costs config.minutesPerSearch. A search that can't run
 *     (a typo, an unknown field) is free and says what's wrong.
 *   - Pinning a line is permanent. A pin that matches a clue earns
 *     xp.cluePinned; one that doesn't costs xp.wrongPin.
 *   - Alerts arrive when the clock passes their minute. Escalate or close
 *     each one: right earns xp.alertRight, wrong or still open at filing
 *     costs xp.alertWrong. Verdicts are stored as SHA-256 hashes.
 *   - The case file's hints cost xp.hint the first time each one opens.
 *   - At 6:00 AM the case file is filed as is.
 *
 * Security note: player input is only parsed and matched, never inserted as
 * markup. Every string reaches the page through textContent.
 */

import { getNightBest, saveNightResult } from "./storage.js";
import { play } from "./sound.js";
import { $, el, tag, formatClock, plural, signed } from "./ui.js";
import { gradeCaseFile, caseFileXp, sha256Hex } from "./answers.js";
import { createCaseFile } from "./casefile.js";
import { renderReview, renderTimeline } from "./report.js";
import { rankFor } from "./ranks.js";
import { showScreen, isScreenVisible } from "./screens.js";
import { nightIntro, shiftOver, page, clearPager, glitch, burst } from "./fx.js";
import { buildLogs, parseQuery, runQuery, cluesForEvent, QueryError } from "./loghunt/logs.js";

const NIGHT = 3;
const DATA_URL = "data/night3.json";
const DAY_LABEL = { fri: "Fri", sat: "Sat" };

let exitToMenu = () => {};
let caseFile = null;

const state = {
  data: null,
  config: null,
  logs: null, // { events, fields }
  minutes: 0,
  searches: 0,
  history: [], // searches run, newest last
  historyIndex: 0,
  pins: [], // { id (event id), clues: [clue ids], at }
  found: new Set(), // clue ids pinned
  alerts: new Map(), // alert id -> { arrivedAt, call, right }
  alertQueue: [], // alert ids waiting for the dialog
  activeAlert: null,
  hintXp: 0,
  warned: new Set(),
  paged: new Set(),
  lastResult: null,
  over: false,
};

/* ---------- Derived values (all from config) ---------- */

const shiftMinutes = () => (state.config.shiftEndHour - state.config.shiftStartHour) * 60;
const minutesLeft = () => Math.max(0, shiftMinutes() - state.minutes);
const searchesLeft = () => Math.floor(minutesLeft() / state.config.minutesPerSearch);
const shiftClock = (minutes = state.minutes) => formatClock(state.config.shiftStartHour * 60 + minutes);

function maxPossibleXp() {
  const { xp } = state.config;
  const { clues, caseFile: questions, alerts } = state.data;
  return clues.length * xp.cluePinned + questions.length * xp.correctAnswer + alerts.length * xp.alertRight;
}

function wrongPins() {
  return state.pins.filter((p) => !p.clues.length).length;
}

function pinXp() {
  const { xp } = state.config;
  return state.found.size * xp.cluePinned + wrongPins() * xp.wrongPin;
}

function alertXp({ final = false } = {}) {
  const { xp } = state.config;
  let total = 0;
  for (const a of state.alerts.values()) {
    if (a.call) total += a.right ? xp.alertRight : xp.alertWrong;
    else if (final) total += xp.alertWrong; // arrived but left open
  }
  return total;
}

function liveXp() {
  return pinXp() + alertXp() + state.hintXp;
}

/* ---------- HUD and session stats ---------- */

function updateHud({ bump = false } = {}) {
  const total = state.data.clues.length;
  const done = state.found.size;
  $("hud-clock").textContent = shiftClock();
  $("hud-progress-text").textContent = `${done} of ${total} evidence pinned`;
  const bar = $("hud-progress");
  bar.setAttribute("aria-label", "Evidence pinned");
  bar.setAttribute("aria-valuemax", String(total));
  bar.setAttribute("aria-valuenow", String(done));
  $("hud-progress-fill").style.width = `${total ? (done / total) * 100 : 0}%`;
  const xpNode = $("hud-xp");
  const xp = state.over ? state.xp : liveXp();
  xpNode.textContent = String(xp);
  $("hud-rank").textContent = rankFor(xp, maxPossibleXp(), state.config.ranks);
  if (bump) {
    xpNode.classList.remove("xp-bump");
    void xpNode.offsetWidth; // restart the animation
    xpNode.classList.add("xp-bump");
  }
}

function updateSession() {
  $("n3-session-time").textContent = shiftClock();
  $("n3-session-searches").textContent = String(state.searches);
  $("n3-session-left").textContent = String(searchesLeft());
  $("n3-session-pins").textContent = String(state.config.maxPins - state.pins.length);
  $("hunt-status-left").textContent = state.over ? "Console closed" : `${plural(searchesLeft(), "search")} left`;
  const openAlerts = [...state.alerts.values()].filter((a) => !a.call).length;
  $("n3-tab-alerts-count").textContent = openAlerts ? `${openAlerts} open` : String(state.alerts.size);
  $("n3-tab-pins-count").textContent = String(state.pins.length);
  $("n3-tab-casefile-count").textContent = `${caseFile.filledCount()}/${state.data.caseFile.length}`;
}

/* ---------- Search ---------- */

function setStatus(text, kind = "") {
  const node = $("q-status");
  node.textContent = text;
  node.className = `siem-status${kind ? ` is-${kind}` : ""}`;
}

function runSearch(event) {
  event?.preventDefault();
  if (state.over) return;
  const input = $("q-input");
  const text = input.value.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, state.config.maxQueryLength);
  let parsed;
  try {
    parsed = parseQuery(text, state.logs.fields);
  } catch (error) {
    if (!(error instanceof QueryError)) throw error;
    setStatus(`Search didn't run (no time used): ${error.message}`, "error");
    play("unflag");
    input.setAttribute("aria-invalid", "true");
    return;
  }
  input.removeAttribute("aria-invalid");
  if (state.history.at(-1) !== text) state.history.push(text);
  state.historyIndex = state.history.length;

  const result = runQuery(state.logs.events, parsed);
  state.searches += 1;
  state.minutes = Math.min(shiftMinutes(), state.minutes + state.config.minutesPerSearch);
  state.lastResult = { text, result };
  renderResults(result);
  burst({ ms: 140, peak: 0.25, sound: false });
  play("flag");

  afterClockMoves();
}

/** Things that happen as the clock moves: warnings, pages, alerts, and the end of the shift. */
function afterClockMoves() {
  updateHud();
  updateSession();
  clockWarnings();
  pagerBeats();
  deliverAlerts();
  if (minutesLeft() === 0) endShift();
}

function onSearchKey(event) {
  const input = event.target;
  if (event.key === "ArrowUp" && state.history.length) {
    event.preventDefault();
    state.historyIndex = Math.max(0, state.historyIndex - 1);
    input.value = state.history[state.historyIndex];
  } else if (event.key === "ArrowDown" && state.history.length) {
    event.preventDefault();
    state.historyIndex = Math.min(state.history.length, state.historyIndex + 1);
    input.value = state.history[state.historyIndex] ?? "";
  }
}

/* ---------- Results ---------- */

const KV = /([a-z_]+)=("[^"]*"|\S+)/g;

/** A line's fields as key/value spans, so the eye can scan them. */
function lineBody(event) {
  const body = event.text.split(" ").slice(3).join(" ");
  const parts = [];
  for (const m of body.matchAll(KV)) {
    parts.push(el("span", { className: "kv" }, [el("span", { className: "kv-k", text: `${m[1]}=` }), el("span", { className: "kv-v", text: m[2] })]));
    parts.push(" ");
  }
  return parts;
}

function stampOf(event) {
  return `${DAY_LABEL[event.fields.day] ?? event.fields.date} ${event.fields.time}`;
}

function pinButton(event) {
  const pinned = state.pins.some((p) => p.id === event.id);
  const button = el("button", {
    className: "pin-btn",
    text: pinned ? "Pinned" : "Pin",
    attrs: { type: "button", "aria-pressed": String(pinned), "aria-label": `${pinned ? "Pinned" : "Pin"}: ${event.source} line at ${stampOf(event)}` },
  });
  button.dataset.event = String(event.id);
  if (pinned || state.over) button.disabled = true;
  return button;
}

function renderResults(result) {
  const cap = state.config.resultRows;
  const box = $("q-results");
  const shown = result.rows.slice(0, cap);
  const cost = `${state.config.minutesPerSearch} minutes. It's ${shiftClock()}.`;

  if (result.kind === "table") {
    const table = el("table", { className: "siem-table is-stats" }, [
      el("caption", { className: "sr-only", text: "Search results table" }),
      el("thead", {}, [el("tr", {}, result.columns.map((c) => el("th", { text: c, attrs: { scope: "col" } })))]),
      el(
        "tbody",
        {},
        shown.map((row) => el("tr", {}, result.columns.map((c) => el("td", { className: c === "count" ? "num" : "mono", text: String(row[c]) })))),
      ),
    ]);
    box.replaceChildren(table);
    setStatus(`${plural(result.matched, "event")} matched, ${plural(result.rows.length, "row")}${result.rows.length > cap ? `, first ${cap} shown` : ""}. Took ${cost}`);
    return;
  }

  if (!result.rows.length) {
    box.replaceChildren(el("p", { className: "siem-empty", text: "No events match. Check the field names and values, or widen the search." }));
    setStatus(`No events matched. Took ${cost}`);
    return;
  }
  const rows = shown.map((event) =>
    el("tr", { className: state.pins.some((p) => p.id === event.id) ? "is-pinned" : "" }, [
      el("td", { className: "siem-time mono", text: stampOf(event) }),
      el("td", { className: "siem-src" }, [el("span", { className: `src-tag src-${event.source}`, text: event.source })]),
      el("td", { className: "siem-line mono" }, lineBody(event)),
      el("td", { className: "siem-pin" }, [pinButton(event)]),
    ]),
  );
  const table = el("table", { className: "siem-table" }, [
    el("caption", { className: "sr-only", text: "Matching log lines" }),
    el("thead", {}, [
      el("tr", {}, [
        el("th", { text: "Time", attrs: { scope: "col" } }),
        el("th", { text: "Source", attrs: { scope: "col" } }),
        el("th", { text: "Event", attrs: { scope: "col" } }),
        el("th", { attrs: { scope: "col" } }, [el("span", { className: "sr-only", text: "Pin" })]),
      ]),
    ]),
    el("tbody", {}, rows),
  ]);
  box.replaceChildren(table);
  const more = result.rows.length > cap ? ` Showing the first ${cap}: narrow it down, or add | tail, | sort, or | count by.` : "";
  setStatus(`${plural(result.matched, "event")} matched${result.rows.length !== result.matched ? `, ${result.rows.length} after the pipes` : ""}.${more} Took ${cost}`);
}

/* ---------- Pins ---------- */

function onResultsClick(event) {
  const button = event.target.closest(".pin-btn");
  if (!button || button.disabled) return;
  pin(Number(button.dataset.event), button);
}

function pin(eventId, button) {
  if (state.over || state.pins.some((p) => p.id === eventId)) return;
  if (state.pins.length >= state.config.maxPins) {
    flash(`You've used all ${state.config.maxPins} pins. The case record is full.`, "warn");
    return;
  }
  const event = state.logs.events[eventId];
  const matched = cluesForEvent(event, state.data.clues, state.logs.fields);
  const fresh = matched.filter((id) => !state.found.has(id));
  state.pins.push({ id: eventId, clues: matched, fresh, at: shiftClock() });
  for (const id of fresh) state.found.add(id);

  button.textContent = "Pinned";
  button.setAttribute("aria-pressed", "true");
  button.setAttribute("aria-label", `Pinned: ${event.source} line at ${stampOf(event)}`);
  button.disabled = true;
  button.closest("tr")?.classList.add("is-pinned");

  const { xp } = state.config;
  const byId = new Map(state.data.clues.map((c) => [c.id, c]));
  if (fresh.length) {
    flash(`Evidence: ${fresh.map((id) => byId.get(id).label).join("; ")} (${signed(fresh.length * xp.cluePinned)} XP)`, "ok");
    play("correct");
  } else if (matched.length) {
    flash("Pinned. It backs up evidence you already have, so no new XP.", "");
    play("flag");
  } else {
    flash(`Pinned, but that line doesn't prove anything about this case (${signed(xp.wrongPin)} XP).`, "fail");
    play("wrong");
  }
  renderPins();
  updateHud({ bump: true });
  updateSession();
}

function flash(text, kind) {
  const node = $("pin-flash");
  node.textContent = text;
  node.className = `pin-flash${kind ? ` is-${kind}` : ""}`;
  node.hidden = false;
}

function renderPins() {
  const byId = new Map(state.data.clues.map((c) => [c.id, c]));
  $("pin-list").replaceChildren(
    ...state.pins.map((p) => {
      const event = state.logs.events[p.id];
      const verdict = p.fresh.length
        ? tag("Evidence", "ok")
        : p.clues.length
          ? tag("Backs up", "muted")
          : tag("Not evidence", "fail");
      const label = p.fresh.length ? p.fresh.map((id) => byId.get(id).label).join("; ") : p.clues.length ? "Same evidence as an earlier pin" : "Doesn't prove anything about this case";
      return el("li", { className: "pin-item" }, [
        el("p", { className: "pin-head" }, [verdict, el("span", { className: "mono dim", text: ` ${stampOf(event)} · ${event.source}` })]),
        el("p", { className: "pin-label", text: label }),
        el("p", { className: "pin-line mono", text: event.text.split(" ").slice(3).join(" ") }),
      ]);
    }),
  );
  $("pin-empty").hidden = state.pins.length > 0;
}

/* ---------- Alerts ---------- */

function deliverAlerts() {
  for (const alert of state.data.alerts) {
    if (alert.at <= state.minutes && !state.alerts.has(alert.id)) {
      state.alerts.set(alert.id, { arrivedAt: shiftClock(alert.at), call: null, right: null });
      state.alertQueue.push(alert.id);
    }
  }
  renderAlerts();
  updateSession();
  if (state.alertQueue.length && !state.activeAlert && !state.over) openAlert(state.alertQueue.shift(), { arriving: true });
}

function alertById(id) {
  return state.data.alerts.find((a) => a.id === id);
}

function openAlert(id, { arriving = false } = {}) {
  const alert = alertById(id);
  const record = state.alerts.get(id);
  state.activeAlert = id;
  $("n3-alert-sev").replaceChildren(tag(alert.severity, alert.severity === "High" ? "fail" : "amber"));
  $("n3-alert-title").textContent = alert.rule;
  $("n3-alert-arrived").textContent = `Arrived ${record.arrivedAt}`;
  $("n3-alert-summary").textContent = alert.summary;
  $("n3-alert-details").replaceChildren(...alert.details.flatMap(([k, v]) => [el("dt", { text: k }), el("dd", { className: "mono", text: v })]));
  showAlertOutcome(alert, record);
  const dialog = $("n3-alert-dialog");
  if (!dialog.open) dialog.showModal();
  if (arriving) {
    glitch({ ms: 700 });
    play("alert");
  }
  (record.call ? $("n3-alert-done") : $("n3-alert-later")).focus();
}

function showAlertOutcome(alert, record) {
  const decided = Boolean(record.call);
  $("n3-alert-actions").hidden = decided;
  $("n3-alert-outcome").hidden = !decided;
  if (!decided) return;
  const { xp } = state.config;
  const callText = record.call === "escalate" ? "You escalated it." : "You closed it as a false positive.";
  $("n3-alert-verdict").replaceChildren(
    record.right ? tag("Right call", "ok") : tag("Wrong call", "fail"),
    el("span", { text: ` ${callText} ${signed(record.right ? xp.alertRight : xp.alertWrong)} XP` }),
  );
  $("n3-alert-explain").textContent = alert.explanation;
  $("n3-alert-check").textContent = alert.check;
}

async function decideAlert(call) {
  const id = state.activeAlert;
  const record = state.alerts.get(id);
  if (!id || !record || record.call || state.over) return;
  const alert = alertById(id);
  record.call = call;
  record.right = (await sha256Hex(`${id}|${call}`)) === alert.verdictHash;
  play(record.right ? "correct" : "wrong");
  if (!record.right) glitch({ ms: 420 });
  showAlertOutcome(alert, record);
  renderAlerts();
  updateHud({ bump: true });
  updateSession();
  $("n3-alert-done").focus();
}

function closeAlertDialog() {
  $("n3-alert-dialog").close();
}

function onAlertDialogClosed() {
  state.activeAlert = null;
  if (state.alertQueue.length && !state.over) {
    openAlert(state.alertQueue.shift(), { arriving: true });
    return;
  }
  if (isScreenVisible("hunt") && !state.over) $("q-input").focus({ preventScroll: true });
}

function renderAlerts() {
  const items = state.data.alerts
    .filter((a) => state.alerts.has(a.id))
    .map((alert) => {
      const record = state.alerts.get(alert.id);
      let status = tag("Open", "amber");
      if (record.call) status = tag(record.call === "escalate" ? "Escalated" : "Closed", record.right ? "ok" : "fail");
      const open = el("button", {
        className: "btn btn-small",
        text: record.call ? "Review" : "Work this alert",
        attrs: { type: "button" },
      });
      open.addEventListener("click", () => openAlert(alert.id));
      return el("li", { className: `alert-item${record.call ? "" : " is-open"}` }, [
        el("p", { className: "alert-head" }, [status, el("span", { className: "mono dim", text: ` ${record.arrivedAt} · ${alert.severity}` })]),
        el("p", { className: "alert-rule", text: alert.rule }),
        el("p", { className: "alert-sum", text: alert.summary }),
        open,
      ]);
    });
  $("alert-list").replaceChildren(...items);
  $("alert-empty").hidden = items.length > 0;
}

/* ---------- Clock ---------- */

function clockWarnings() {
  for (const threshold of state.config.clockWarningsMinutesLeft) {
    if (minutesLeft() <= threshold && minutesLeft() > 0 && !state.warned.has(threshold)) {
      state.warned.add(threshold);
      setStatus(`${$("q-status").textContent} ${shiftClock()}: ${plural(minutesLeft(), "minute")} left (${plural(searchesLeft(), "search")}).`, "warn");
    }
  }
}

function pagerBeats() {
  const due = (state.data.pager ?? []).filter((p) => p.at <= state.minutes && !state.paged.has(p.at));
  for (const beat of due) state.paged.add(beat.at);
  const latest = due.at(-1);
  if (!latest) return;
  page({ from: latest.from, time: shiftClock(latest.at), text: latest.text });
  if (due.some((p) => p.effect === "flicker")) glitch({ ms: 1500 });
}

function endShift() {
  setStatus(`${shiftClock()}. The day crew has the console now.`, "warn");
  if (state.config.autoSubmitAtShiftEnd !== false) fileCase({ auto: true });
}

/* ---------- Side pane tabs ---------- */

const TABS = ["alerts", "pins", "casefile"];

function selectTab(name, { focus = false } = {}) {
  for (const tab of TABS) {
    const on = tab === name;
    const button = $(`n3-tab-${tab}`);
    button.setAttribute("aria-selected", String(on));
    button.tabIndex = on ? 0 : -1;
    $(`n3-panel-${tab}`).hidden = !on;
  }
  if (focus) $(`n3-tab-${name}`).focus();
}

function onTabKey(event) {
  const index = TABS.findIndex((t) => `n3-tab-${t}` === event.target.id);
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

/* ---------- Filing ---------- */

function requestFile() {
  if (state.over) return;
  const invalid = caseFile.validateAll();
  const summary = $("n3-cf-summary");
  if (invalid.length) {
    summary.textContent = `Fix ${invalid.length === 1 ? "1 field" : `${invalid.length} fields`} before filing: ${invalid.map((q) => q.label).join(", ")}.`;
    summary.hidden = false;
    caseFile.focusField(invalid[0]);
    return;
  }
  summary.hidden = true;
  const blanks = caseFile.blankQuestions();
  $("n3-submit-blanks").hidden = blanks.length === 0;
  $("n3-submit-blank-list").replaceChildren(...blanks.map((q) => el("li", { text: q.label })));
  const open = [...state.alerts.values()].filter((a) => !a.call).length;
  $("n3-submit-alerts").hidden = open === 0;
  $("n3-submit-alerts").textContent = open ? `${plural(open, "alert")} still open. Open alerts count as wrong calls.` : "";
  $("n3-submit-desc").textContent = `Filing closes the SIEM console at ${shiftClock()}. You can't search, pin, or change your answers after that.`;
  $("n3-submit-dialog").showModal();
}

async function fileCase({ auto = false } = {}) {
  if (state.over) return;
  state.over = true;
  if ($("n3-alert-dialog").open) $("n3-alert-dialog").close();
  state.alertQueue = [];
  const filedAt = shiftClock();
  $("q-input").disabled = true;
  $("q-run").disabled = true;
  caseFile.setDisabled(true);
  $("n3-cf-submit-btn").disabled = true;
  for (const b of document.querySelectorAll("#q-results .pin-btn")) b.disabled = true;

  const responses = caseFile.responses();
  const grades = await gradeCaseFile(state.data.caseFile, responses);
  const answerXp = caseFileXp(grades, state.config.xp);
  const parts = { pins: pinXp(), alerts: alertXp({ final: true }), hints: state.hintXp, answers: answerXp };
  state.xp = parts.pins + parts.alerts + parts.hints + parts.answers;
  updateSession();
  renderReport({ grades, responses, parts, filedAt, auto });
}

/* ---------- End of shift report ---------- */

function renderReport({ grades, responses, parts, filedAt, auto }) {
  const { caseFile: questions, clues, debrief, briefing, alerts } = state.data;
  const rank = rankFor(state.xp, maxPossibleXp(), state.config.ranks);
  const correct = grades.filter((g) => g.correct).length;
  const rightCalls = [...state.alerts.values()].filter((a) => a.right).length;

  $("n3-results-report-id").textContent = `${briefing.caseId}-N${NIGHT}`;
  $("n3-results-filed").textContent = auto ? `Filed automatically at ${filedAt} · Case ${briefing.caseId}` : `Filed by you at ${filedAt} · Case ${briefing.caseId}`;
  $("n3-results-title").textContent = correct === questions.length ? "Case solved." : correct >= Math.ceil(questions.length / 2) ? "Case filed." : "Case filed with gaps.";
  $("n3-results-rank").textContent = rank;

  const stats = [
    ["Case file answers right", `${correct} / ${questions.length}`],
    ["Evidence pinned", `${state.found.size} / ${clues.length}`],
    ["Pins that weren't evidence", String(wrongPins())],
    ["Alerts called right", `${rightCalls} / ${alerts.length}`],
    ["Searches run", String(state.searches)],
    ["Evidence XP", signed(parts.pins)],
    ["Alert XP", signed(parts.alerts)],
    ["Hint XP", signed(parts.hints)],
    ["Case file XP", signed(parts.answers)],
    ["Final XP", String(state.xp)],
  ];
  $("n3-results-stats").replaceChildren(...stats.flatMap(([label, value]) => [el("dt", { text: label }), el("dd", { text: value })]));

  const { best, isNewBest } = saveNightResult(NIGHT, { xp: state.xp, rank });
  $("n3-results-best").textContent = isNewBest ? "New personal best. Saved to your file." : `Your best on file: ${best.bestXp} XP, ${best.bestRank}`;

  renderReview({ list: $("n3-review-list"), summary: $("n3-review-summary") }, questions, grades, responses, state.config.xp);
  renderAlertReview();
  renderTimeline($("n3-timeline"), debrief.timeline, state.found, { seenText: "Pinned", unseenText: "Not pinned" });
  const { decode } = debrief;
  $("n3-decode-heading").textContent = decode.title;
  $("n3-decode-text").textContent = decode.text;
  $("n3-decode-status").textContent = state.found.has(decode.clue) ? decode.seen : decode.unseen;
  $("n3-recs").replaceChildren(...debrief.recommendations.map((text) => el("li", { text })));
  $("n3-next").textContent = debrief.nextNight;

  updateHud();
  play("clockOut");
  showScreen("n3-results");
  if (auto) shiftOver({ night: NIGHT, shiftDate: state.data.shiftDate });
  $("n3-results-title").setAttribute("tabindex", "-1");
  $("n3-results-title").focus({ preventScroll: true });
}

function renderAlertReview() {
  const { xp } = state.config;
  $("n3-alert-review").replaceChildren(
    ...state.data.alerts.map((alert) => {
      const record = state.alerts.get(alert.id);
      let status;
      let line;
      let points = 0;
      if (!record) {
        status = tag("Not reached", "muted");
        line = "Filed before this alert arrived. No XP either way.";
      } else if (!record.call) {
        status = tag("Left open", "fail");
        line = "You didn't decide. An open alert counts as a wrong call.";
        points = xp.alertWrong;
      } else {
        status = record.right ? tag("Right call", "ok") : tag("Wrong call", "fail");
        line = record.call === "escalate" ? "You escalated it." : "You closed it as a false positive.";
        points = record.right ? xp.alertRight : xp.alertWrong;
      }
      return el("li", { className: `review-item${record?.right ? " is-pass" : ""}` }, [
        el("div", { className: "review-head" }, [status, el("span", { text: alert.severity }), el("span", { text: `${signed(points)} XP` })]),
        el("div", { className: "review-body" }, [
          el("h3", { text: alert.rule }),
          el("p", { className: "review-prompt", text: alert.summary }),
          el("p", { className: `review-answer ${record?.right ? "is-pass" : "is-fail"}`, text: line }),
          el("p", { className: "review-why", text: alert.explanation }),
          el("p", { className: "review-label", text: "Search that settles it" }),
          el("p", { className: "review-evidence mono", text: alert.check }),
        ]),
      ]);
    }),
  );
}

/* ---------- Handoff and starting the shift ---------- */

function briefingParagraphs() {
  const lines = state.logs.events.length.toLocaleString("en-US");
  return state.data.briefing.paragraphs.map((p) => p.replace("{lines}", lines).replace("{minutes}", String(state.config.minutesPerSearch)));
}

function renderBriefing() {
  const { briefing, title } = state.data;
  const { shiftStartHour, shiftEndHour, minutesPerSearch } = state.config;
  $("n3-briefing-title").textContent = title;
  $("n3-briefing-ticket").textContent = briefing.caseId;
  $("n3-ticket-field").textContent = briefing.caseId;
  $("n3-briefing-from").textContent = briefing.from;
  $("n3-briefing-console").textContent = `${briefing.console} (read-only)`;
  $("n3-briefing-shift").textContent = `${formatClock(shiftStartHour * 60)} to ${formatClock(shiftEndHour * 60)}`;
  $("n3-briefing-priority").textContent = briefing.priority;
  $("n3-briefing-time").textContent = `${minutesPerSearch} minutes per search (${shiftMinutes() / minutesPerSearch} searches until 6:00 AM)`;
  $("n3-briefing-body").replaceChildren(...briefingParagraphs().map((text) => el("p", { text })));
  const best = getNightBest(NIGHT);
  $("n3-briefing-best").hidden = !best;
  $("n3-briefing-best").textContent = best ? `Your best on file: ${best.bestXp} XP, ${best.bestRank}` : "";
}

/** The field guide inside the console, built from the data. */
function renderGuide() {
  const { sources, fieldGuide, examples } = state.data.logs;
  $("q-sources").replaceChildren(
    ...Object.entries(sources).flatMap(([key, s]) => [el("dt", {}, [el("span", { className: `src-tag src-${key}`, text: key }), ` ${s.label} · ${s.dvc}`]), el("dd", { text: s.about })]),
  );
  $("q-fields").replaceChildren(...fieldGuide.map(([f, d]) => el("tr", {}, [el("td", { className: "mono", text: f }), el("td", { text: d })])));
  $("q-examples").replaceChildren(
    ...examples.map((text) => {
      const button = el("button", { className: "example-btn mono", text, attrs: { type: "button", "aria-label": `Put this search in the box: ${text}` } });
      button.addEventListener("click", () => {
        const input = $("q-input");
        input.value = text;
        input.focus();
      });
      return el("li", {}, [button]);
    }),
  );
}

function buildHelpDialog() {
  const { briefing } = state.data;
  $("n3-help-title").textContent = `Case ${briefing.caseId}: handoff`;
  $("n3-help-from").textContent = `From ${briefing.from}`;
  $("n3-help-body").replaceChildren(...briefingParagraphs().map((text) => el("p", { text })));
  const lists = document.querySelectorAll("#screen-n3-briefing .legend, #screen-n3-briefing .legend-title");
  $("n3-help-legend").replaceChildren(...[...lists].map((node) => node.cloneNode(true)));
}

export function openBriefing() {
  renderBriefing();
  buildHelpDialog();
  state.minutes = 0;
  state.pins = [];
  state.found = new Set();
  state.alerts = new Map();
  state.hintXp = 0;
  state.over = false;
  updateHud();
  showScreen("n3-briefing");
  $("n3-start-btn").focus({ preventScroll: true });
}

function startShift() {
  Object.assign(state, {
    minutes: 0,
    searches: 0,
    history: [],
    historyIndex: 0,
    pins: [],
    found: new Set(),
    alerts: new Map(),
    alertQueue: [],
    activeAlert: null,
    hintXp: 0,
    warned: new Set(),
    paged: new Set(),
    lastResult: null,
    over: false,
  });
  clearPager();
  caseFile.reset();
  $("q-input").value = "";
  $("q-input").disabled = false;
  $("q-run").disabled = false;
  $("q-input").removeAttribute("aria-invalid");
  $("q-results").replaceChildren(el("p", { className: "siem-empty", text: "Results show up here. Start with something you already know." }));
  setStatus("Ready. Nothing searched yet.");
  $("pin-flash").hidden = true;
  $("n3-cf-submit-btn").disabled = false;
  $("n3-cf-summary").hidden = true;
  selectTab("alerts");
  renderPins();
  renderAlerts();
  updateHud();
  updateSession();
  showScreen("hunt");
  $("q-input").focus({ preventScroll: true });
  nightIntro({ night: NIGHT, title: state.data.title.replace(/^Night \d+: /, ""), shiftDate: state.data.shiftDate });
}

/* ---------- Hooks for the app shell ---------- */

export function isShiftInProgress() {
  return isScreenVisible("hunt") && !state.over;
}

export function openHelp() {
  if (!isScreenVisible("hunt")) return;
  $("n3-help-dialog").showModal();
}

export function onProgressReset() {
  $("n3-briefing-best").hidden = true;
  $("n3-briefing-best").textContent = "";
  if (isScreenVisible("n3-results")) $("n3-results-best").textContent = "No saved best score on file.";
}

/* ---------- Setup ---------- */

function validateData(data) {
  const ok =
    data &&
    data.config &&
    data.config.xp &&
    Array.isArray(data.config.ranks) &&
    data.config.ranks.length > 0 &&
    Number.isFinite(data.config.minutesPerSearch) &&
    data.config.minutesPerSearch > 0 &&
    Number.isFinite(data.config.maxPins) &&
    Number.isFinite(data.config.resultRows) &&
    data.logs &&
    data.logs.sources &&
    Array.isArray(data.logs.generators) &&
    Array.isArray(data.clues) &&
    Array.isArray(data.alerts) &&
    data.alerts.every((a) => typeof a.verdictHash === "string" && Number.isFinite(a.at)) &&
    Array.isArray(data.caseFile) &&
    data.caseFile.every((q) => Array.isArray(q.answerHashes)) &&
    data.debrief &&
    Array.isArray(data.debrief.timeline) &&
    Array.isArray(data.debrief.recommendations) &&
    data.debrief.decode;
  if (!ok) throw new Error("Night 3 data is malformed.");
  return data;
}

function closeOnBackdrop(dialog) {
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) dialog.close();
  });
}

export function init({ onExit }) {
  exitToMenu = onExit;
  $("n3-start-btn").addEventListener("click", startShift);
  $("n3-briefing-back-btn").addEventListener("click", () => exitToMenu());
  $("n3-results-menu-btn").addEventListener("click", () => exitToMenu());
  $("n3-replay-btn").addEventListener("click", startShift);

  $("q-form").addEventListener("submit", runSearch);
  $("q-input").addEventListener("keydown", onSearchKey);
  $("q-results").addEventListener("click", onResultsClick);

  for (const tab of TABS) {
    $(`n3-tab-${tab}`).addEventListener("click", () => selectTab(tab));
    $(`n3-tab-${tab}`).addEventListener("keydown", onTabKey);
  }

  $("n3-alert-escalate").addEventListener("click", () => decideAlert("escalate"));
  $("n3-alert-close").addEventListener("click", () => decideAlert("close"));
  $("n3-alert-later").addEventListener("click", closeAlertDialog);
  $("n3-alert-done").addEventListener("click", closeAlertDialog);
  $("n3-alert-try").addEventListener("click", () => {
    const text = $("n3-alert-check").textContent;
    closeAlertDialog();
    $("q-input").value = text;
    $("q-input").focus();
  });
  $("n3-alert-dialog").addEventListener("close", onAlertDialogClosed);

  $("n3-cf-submit-btn").addEventListener("click", requestFile);
  $("n3-submit-cancel").addEventListener("click", () => $("n3-submit-dialog").close());
  $("n3-submit-confirm").addEventListener("click", () => {
    $("n3-submit-dialog").close();
    fileCase();
  });
  closeOnBackdrop($("n3-submit-dialog"));
  $("n3-help-close").addEventListener("click", () => $("n3-help-dialog").close());
  closeOnBackdrop($("n3-help-dialog"));
  $("n3-help-dialog").addEventListener("close", () => {
    if (isShiftInProgress()) $("q-input").focus({ preventScroll: true });
  });
}

/** Fetch and check Night 3's data, then build the logs. Returns the data; throws if it can't load. */
export async function load() {
  const response = await fetch(DATA_URL, { headers: { Accept: "application/json" } });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  state.data = validateData(await response.json());
  state.config = state.data.config;
  state.logs = buildLogs(state.data.logs);
  $("q-input").maxLength = state.config.maxQueryLength;
  $("q-cost").textContent = `Each search uses ${state.config.minutesPerSearch} minutes of the shift. Up and Down bring back earlier searches.`;

  caseFile = createCaseFile($("n3-cf-fields"), state.data.caseFile, {
    prefix: "n3cf",
    hintCost: state.config.xp.hint,
    onChange: updateSession,
    onHint: () => {
      state.hintXp += state.config.xp.hint;
      play("unflag");
      updateHud({ bump: true });
    },
  });
  renderBriefing();
  renderGuide();
  buildHelpDialog();
  return state.data;
}
