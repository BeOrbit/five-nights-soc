/**
 * App shell: the entry point loaded by index.html.
 *
 * Owns everything that isn't a single night: powering on the monitor, the
 * logon screen, the desktop and its Shift Scheduler (including which nights
 * are unlocked), the onboarding memo, credits, settings, the taskbar's Log
 * off and "?" buttons, and the screen effects between screens. Each night
 * lives in its own module and exposes init(), load(), openBriefing(),
 * isShiftInProgress(), openHelp(), and onProgressReset().
 * The desk phone (phone.js) and Voicemail (calls.js) are shared by all of them.
 */

import { getNightBest } from "./storage.js";
import { initSettings } from "./settings.js";
import { $, el, signed, tag } from "./ui.js";
import { sortRanks } from "./ranks.js";
import { showScreen, onScreenChange } from "./screens.js";
import { initFx, boot, burst, startAmbient, stopAmbient, clearPager } from "./fx.js";
import * as night1 from "./night1.js";
import * as night2 from "./night2.js";
import * as night3 from "./night3.js";
import * as night4 from "./night4.js";
import * as night5 from "./night5.js";
import { initPhone } from "./phone.js";
import * as calls from "./calls.js";

/**
 * Every shift on the schedule. An entry with `soon: true` shows as
 * "Not scheduled" (none left now that Night 5 is built).
 */
const NIGHTS = [
  {
    night: 1,
    clock: "36 minutes per email",
    title: "The Inbox",
    date: "Fri 11/27",
    summary: "Phishing triage. Work the SOC inbox one forwarded email at a time and decide what's real before the day crew gets in.",
    module: night1,
  },
  {
    night: 2,
    clock: "5 minutes per command",
    title: "The Terminal",
    date: "Sat 11/28",
    summary: "Someone used a stolen password on a reporting server. You get a read-only SSH session and six hours to work out what they did there.",
    module: night2,
  },
  {
    night: 3,
    clock: "6 minutes per search",
    title: "The Log Hunt",
    date: "Sun 11/29",
    summary: "Two days of firewall, proxy, and DNS logs, a search console, and one question: did anything leave the building?",
    module: night3,
  },
  {
    night: 4,
    clock: "Real time, about 9 minutes",
    title: "Lockdown",
    date: "Mon 11/30",
    summary: "The attacker is still around. Rebuild the firewall and DNS rules card by card, line up the cleanup, and decide which coworkers to trust. The clock runs in real time.",
    module: night4,
  },
  {
    night: 5,
    clock: "Real time, about 9 minutes, 3 strikes",
    title: "Full Incident",
    date: "Tue 12/1",
    summary: "The last shift. Someone got in through an inbox. The mail queue, the shell, the logs, and the response console, all at once, in real time. Three wrong calls and Kestrel is breached.",
    module: night5,
  },
];

const loadState = new Map(); // night -> "loading" | "ready" | "failed"
let selected = 1;

/* ---------- Unlocks ---------- */

/** Night 1 is always open; each later night opens once the one before it has a saved result. */
export function isNightUnlocked(night) {
  return night <= 1 || getNightBest(night - 1) !== null;
}

function nightStatus(info) {
  if (info.soon) return { text: "Not scheduled", kind: "muted" };
  if (!isNightUnlocked(info.night)) return { text: "Locked", kind: "locked" };
  if (loadState.get(info.night) === "failed") return { text: "Unavailable", kind: "fail" };
  if (getNightBest(info.night)) return { text: "Complete", kind: "ok" };
  return { text: "Open", kind: "amber" };
}

/* ---------- Desktop: Shift Scheduler ---------- */

function bestText(night) {
  const best = getNightBest(night);
  return best ? `${best.bestXp} XP, ${best.bestRank}` : null;
}

function renderScheduler() {
  const rows = NIGHTS.map((info) => {
    const status = nightStatus(info);
    const open = !info.soon && isNightUnlocked(info.night);
    const best = open ? getNightBest(info.night) : null;
    const pick = el("button", {
      className: "sched-pick",
      text: info.title,
      attrs: { type: "button", "aria-pressed": String(info.night === selected) },
    });
    const row = el(
      "tr",
      { className: [open ? "is-open" : "is-locked", info.night === selected ? "is-selected" : ""].join(" ").trim() },
      [
        el("td", { className: "sched-night", text: `N${info.night}` }),
        el("td", {}, [pick]),
        el("td", { className: "sched-date", text: info.date }),
        el("td", {}, [tag(status.text, status.kind)]),
        el("td", { className: "sched-best", text: best ? `${best.bestXp} XP` : "—" }),
      ],
    );
    row.dataset.night = String(info.night);
    return row;
  });
  $("sched-rows").replaceChildren(...rows);

  const doneCount = NIGHTS.filter((n) => !n.soon && getNightBest(n.night)).length;
  const openCount = NIGHTS.filter((n) => !n.soon && isNightUnlocked(n.night) && !getNightBest(n.night)).length;
  const allDone = doneCount === NIGHTS.length;
  const parts = [`${NIGHTS.length} shifts`];
  if (allDone) parts.push("all five complete");
  else {
    if (doneCount) parts.push(`${doneCount} complete`);
    parts.push(`${openCount} open`);
  }
  $("sched-status").textContent = parts.join(" · ");
  $("sticky-default").hidden = allDone;
  $("sticky-done").hidden = !allDone;
  renderDetail();
}

function renderDetail() {
  const info = NIGHTS.find((n) => n.night === selected);
  const status = nightStatus(info);
  $("sched-d-kicker").textContent = `Night ${info.night} · ${info.date}`;
  $("sched-d-title").textContent = info.title;
  $("sched-d-summary").textContent = info.summary;
  $("sched-d-shift").textContent = info.soon ? "—" : "12:00 AM to 6:00 AM";
  $("sched-d-clock").textContent = info.clock ?? "—";
  $("sched-d-best").textContent = (!info.soon && isNightUnlocked(info.night) && bestText(info.night)) || "None on file";

  const button = $("sched-clockin");
  const loaded = loadState.get(info.night);
  button.disabled = true;
  if (info.soon) button.textContent = "Not scheduled yet";
  else if (status.kind === "locked") button.textContent = `Locked: finish Night ${info.night - 1} first`;
  else if (loaded === "failed") button.textContent = "Unavailable";
  else if (loaded !== "ready") button.textContent = "Loading…";
  else {
    button.disabled = false;
    button.textContent = `Clock in for Night ${info.night}`;
  }
}

function pickButton(night) {
  return $("sched-rows").querySelector(`tr[data-night="${night}"] .sched-pick`);
}

function select(night, { focus = false } = {}) {
  selected = night;
  renderScheduler();
  if (focus) pickButton(night)?.focus();
}

function clockIn() {
  const info = NIGHTS.find((n) => n.night === selected);
  if (!info || info.soon || !isNightUnlocked(info.night) || loadState.get(info.night) !== "ready") return;
  info.module.openBriefing();
}

/** The first open night that isn't complete yet, or else the last open one. */
function defaultSelection() {
  const open = NIGHTS.filter((n) => !n.soon && isNightUnlocked(n.night));
  const next = open.find((n) => !getNightBest(n.night));
  return (next ?? open[open.length - 1] ?? NIGHTS[0]).night;
}

function showMenu() {
  selected = defaultSelection();
  renderScheduler();
  showScreen("menu");
  $("sched-clockin").focus({ preventScroll: true });
}

/* ---------- Logon ---------- */

let loggedOn = false;

function logOn(event) {
  event.preventDefault();
  if (loggedOn) return;
  loggedOn = true;
  const status = $("logon-status");
  $("logon-btn").disabled = true;
  status.textContent = "Applying your personal settings…";
  setTimeout(() => {
    status.textContent = "";
    $("logon-btn").disabled = false;
    try {
      sessionStorage.setItem("fns.loggedOn", "1");
    } catch {
      // Storage blocked: the logon screen shows again next time.
    }
    showMenu();
  }, 700);
}

/* ---------- Onboarding memo ---------- */

function xpRow([label, value]) {
  return el("tr", {}, [el("td", { text: label }), el("td", { text: `${signed(value)} XP` })]);
}

/** Fill the memo's scoring and rank tables from Night 1's config, so they never go stale. */
function renderMemo({ xp, ranks }) {
  $("memo-xp").replaceChildren(
    ...[
      ["Correct call", xp.correctCall],
      ["Each real red flag you flag", xp.redFlagFound],
      ["Each thing you flag that isn't a red flag", xp.falseFlag],
      ["Wrong call", xp.wrongCall],
    ].map(xpRow),
  );
  $("memo-ranks").replaceChildren(
    ...sortRanks(ranks).map((r) =>
      el("tr", {}, [
        el("td", { text: r.name }),
        el("td", { text: r.minPercent === 0 ? "Starting rank" : `${r.minPercent}% or more` }),
      ]),
    ),
  );
}

/** Night 2's part of the memo: clock cost and scoring, from Night 2's config. */
function renderMemoNight2({ xp, minutesPerCommand, shiftStartHour, shiftEndHour }) {
  $("memo-n2-minutes").textContent = String(minutesPerCommand);
  $("memo-n2-commands").textContent = String(((shiftEndHour - shiftStartHour) * 60) / minutesPerCommand);
  $("memo-n2-xp").replaceChildren(
    ...[
      ["Correct answer", xp.correctAnswer],
      ["Wrong or blank answer", xp.wrongAnswer],
      ["Each key piece of evidence found", xp.clueFound],
    ].map(xpRow),
  );
}

/** Night 3's part of the memo: search cost and scoring, from Night 3's config. */
function renderMemoNight3({ xp, minutesPerSearch, shiftStartHour, shiftEndHour }) {
  $("memo-n3-minutes").textContent = String(minutesPerSearch);
  $("memo-n3-searches").textContent = String(((shiftEndHour - shiftStartHour) * 60) / minutesPerSearch);
  $("memo-n3-xp").replaceChildren(
    ...[
      ["Correct answer", xp.correctAnswer],
      ["Wrong or blank answer", xp.wrongAnswer],
      ["Each key log line you pin", xp.cluePinned],
      ["Each pin that isn't evidence", xp.wrongPin],
      ["Alert handled correctly", xp.alertRight],
      ["Alert handled wrong, or left open", xp.alertWrong],
      ["Opening a field's hint", xp.hint],
    ].map(xpRow),
  );
}

/** Night 4's part of the memo: real-time length and scoring, from Night 4's config. */
function renderMemoNight4({ xp, msPerGameMinute, shiftStartHour, shiftEndHour }) {
  $("memo-n4-real").textContent = String(Math.round(((shiftEndHour - shiftStartHour) * 60 * msPerGameMinute) / 60000));
  $("memo-n4-xp").replaceChildren(
    ...[
      ["Attack stopped", xp.attemptBlocked],
      ["Attack that gets through", xp.attemptSpread],
      ["Request answered right", xp.requestRight],
      ["Request answered wrong, or left unanswered", xp.requestWrong],
      ["Phone request verified with a callback", xp.callRight],
      ["Phone request refused without checking", xp.callOk],
      ["Phone request granted", xp.callWrong],
      ["Runbook in the right order", xp.runbookPerfect],
      ["Each step that isn't part of the runbook", xp.runbookDecoy],
      ["Every business service working at 6 AM", xp.servicesAllUp],
      ["Each business service broken at 6 AM", xp.serviceBroken],
    ].map(xpRow),
  );
}

/** Night 5's part of the memo: real-time length, strikes, and scoring, from Night 5's config. */
function renderMemoNight5({ xp, msPerGameMinute, shiftStartHour, shiftEndHour, maxStrikes }) {
  $("memo-n5-real").textContent = String(Math.round(((shiftEndHour - shiftStartHour) * 60 * msPerGameMinute) / 60000));
  $("memo-n5-strikes").textContent = String(maxStrikes);
  $("memo-n5-xp").replaceChildren(
    ...[
      ["Email called right", xp.emailRight],
      ["Email called wrong (also a strike)", xp.emailWrong],
      ["Email left unanswered at 6 AM", xp.emailUnanswered],
      ["Attack stopped", xp.waveBlocked],
      ["Attack that gets through (also a strike)", xp.waveSpread],
      ["Response step that was needed", xp.actionRight],
      ["Response action that was more than needed", xp.actionUnneeded],
      ["Response action that hurts the business (also a strike)", xp.actionWrong],
      ["Phone request verified with a callback", xp.callRight],
      ["Phone request granted (also a strike)", xp.callWrong],
      ["Each piece of evidence found", xp.clueFound],
      ["Correct case file answer", xp.correctAnswer],
      ["Wrong or blank case file answer", xp.wrongAnswer],
      ["Surviving to 6 AM", xp.survived],
    ].map(xpRow),
  );
}

/* ---------- Taskbar ---------- */

function anyShiftInProgress() {
  return NIGHTS.some((n) => n.module?.isShiftInProgress());
}

/** Taskbar "Log off": confirm first if a shift is under way. */
function requestLogoff() {
  if (anyShiftInProgress()) $("logoff-dialog").showModal();
  else showMenu();
}

/** Taskbar "?": reopen the handoff for whichever night is on screen. */
function openHelp() {
  if (night5.isShiftInProgress()) night5.openHelp();
  else if (night4.isShiftInProgress()) night4.openHelp();
  else if (night3.isShiftInProgress()) night3.openHelp();
  else if (night2.isShiftInProgress()) night2.openHelp();
  else night1.openBriefingDialog();
}

/** After "Reset progress", forget best scores everywhere and lock later nights again. */
function onProgressReset() {
  for (const info of NIGHTS) info.module?.onProgressReset();
  calls.onProgressReset();
  selected = 1;
  renderScheduler();
}

/* ---------- Screen effects ---------- */

const SHIFT_SCREENS = new Set(["inbox", "terminal", "hunt", "lockdown", "incident"]);

function onScreen(name, previous) {
  if (previous && previous !== name) burst();
  if (SHIFT_SCREENS.has(name)) startAmbient();
  else {
    stopAmbient();
    clearPager();
  }
}

/* ---------- Setup ---------- */

function bindEvents() {
  $("logon-form").addEventListener("submit", logOn);

  $("sched-rows").addEventListener("click", (event) => {
    const row = event.target.closest("tr[data-night]");
    if (row) select(Number(row.dataset.night), { focus: true });
  });
  $("sched-rows").addEventListener("dblclick", (event) => {
    if (event.target.closest("tr[data-night]")) clockIn();
  });
  // Up and Down move through the list, like a real list view.
  $("sched-rows").addEventListener("keydown", (event) => {
    if (!event.target.closest(".sched-pick")) return;
    const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    select(Math.min(NIGHTS.length, Math.max(1, selected + step)), { focus: true });
  });
  $("sched-clockin").addEventListener("click", clockIn);

  $("icon-scheduler").addEventListener("click", () => pickButton(selected)?.focus());
  $("menu-howto-btn").addEventListener("click", () => {
    showScreen("howto");
    $("howto-back-btn").focus({ preventScroll: true });
  });
  $("menu-settings-btn").addEventListener("click", () => $("settings-btn").click());
  $("menu-credits-btn").addEventListener("click", () => $("credits-dialog").showModal());
  $("credits-close").addEventListener("click", () => $("credits-dialog").close());
  $("howto-back-btn").addEventListener("click", showMenu);

  $("logoff-btn").addEventListener("click", requestLogoff);
  $("logoff-cancel").addEventListener("click", () => $("logoff-dialog").close());
  $("logoff-confirm").addEventListener("click", () => {
    $("logoff-dialog").close();
    showMenu();
  });
  $("help-btn").addEventListener("click", openHelp);

  // Clicking the dark backdrop closes a dialog, like pressing Escape.
  for (const id of ["credits-dialog", "logoff-dialog"]) {
    $(id).addEventListener("click", (event) => {
      if (event.target === $(id)) $(id).close();
    });
  }

  initSettings({ onReset: onProgressReset });
  initFx();
  initPhone();
  calls.initVoicemail();
  onScreenChange(onScreen);
}

async function init() {
  bindEvents();
  const playable = NIGHTS.filter((n) => n.module);
  for (const info of playable) {
    info.module.init({ onExit: showMenu });
    loadState.set(info.night, "loading");
  }

  try {
    loggedOn = sessionStorage.getItem("fns.loggedOn") === "1";
  } catch {
    // Storage blocked: show the logon screen.
  }
  selected = defaultSelection();
  renderScheduler();
  showScreen(loggedOn ? "menu" : "logon");

  // The monitor powers on while every night loads; one failing doesn't block the others.
  const powerOn = boot();
  calls.loadCalls().catch((error) => console.error("Failed to load the phone calls:", error));
  const results = await Promise.allSettled(playable.map((n) => n.module.load()));
  const memo = { 1: renderMemo, 2: renderMemoNight2, 3: renderMemoNight3, 4: renderMemoNight4, 5: renderMemoNight5 };
  playable.forEach((info, i) => {
    const result = results[i];
    if (result.status === "fulfilled") {
      loadState.set(info.night, "ready");
      memo[info.night]?.(result.value.config);
    } else {
      console.error(`Failed to load Night ${info.night}:`, result.reason);
      loadState.set(info.night, "failed");
    }
  });
  if (loadState.get(1) === "failed") {
    const msg = $("load-error");
    msg.textContent = "Couldn't reach the shift schedule. Refresh the page to try again.";
    msg.hidden = false;
  }
  renderScheduler();

  await powerOn;
  $(loggedOn ? "sched-clockin" : "logon-btn").focus({ preventScroll: true });
}

init();
