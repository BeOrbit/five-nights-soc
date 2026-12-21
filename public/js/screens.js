/**
 * Screen switching and the taskbar, shared by every night.
 *
 * Each screen is a <section id="screen-NAME">. The taskbar shows the active
 * "window" title, and the shift tray (XP, rank, progress) only appears while
 * a shift is under way. The logon screen has no taskbar at all, like a real
 * workstation before anyone signs in.
 *
 * Everything scrolls inside the monitor's glass (#glass-scroll), not the
 * page, so the monitor frame stays put.
 */

import { $ } from "./ui.js";

const SCREENS = {
  logon: { task: "", bare: true },
  menu: { task: "Desktop: SOC-WS-07" },
  howto: { task: "KL-SOC-MEMO-0412.txt" },
  briefing: { task: "Handoff Log", shift: true },
  inbox: { task: "Mail Triage: SOC Queue", shift: true, help: true },
  results: { task: "End of Shift Report", shift: true },
  "n2-briefing": { task: "Handoff Log: KL-IR-2026-0047", shift: true },
  terminal: { task: "SSH: soc-analyst@kl-rpt-01", shift: true, help: true },
  "n2-results": { task: "End of Shift Report: KL-IR-2026-0047", shift: true },
  "n3-briefing": { task: "Handoff Log: KL-IR-2026-0048", shift: true },
  hunt: { task: "SIEM Console: KL-SIEM-01", shift: true, help: true },
  "n3-results": { task: "End of Shift Report: KL-IR-2026-0048", shift: true },
  "n4-briefing": { task: "Handoff Log: KL-IR-2026-0049", shift: true },
  lockdown: { task: "Change Console: KL-NETOPS", shift: true, help: true },
  "n4-results": { task: "End of Shift Report: KL-IR-2026-0049", shift: true },
  "n5-briefing": { task: "Handoff Log: KL-IR-2026-0050", shift: true },
  incident: { task: "War Room: KL-IR-2026-0050", shift: true, help: true },
  "n5-results": { task: "End of Shift Report: KL-IR-2026-0050", shift: true },
};

const listeners = [];
let current = null;

/** Run `fn(name, previous)` before every screen change (for example, to close a tooltip). */
export function onScreenChange(fn) {
  listeners.push(fn);
}

export function showScreen(name) {
  const info = SCREENS[name];
  if (!info) throw new Error(`Unknown screen: ${name}`);
  const previous = current;
  current = name;
  for (const fn of listeners) fn(name, previous);
  for (const screen of Object.keys(SCREENS)) {
    const node = $(`screen-${screen}`);
    if (node) node.hidden = screen !== name;
  }
  document.querySelector(".taskbar").hidden = Boolean(info.bare);
  $("help-btn").hidden = !info.help;
  $("logoff-btn").hidden = name === "menu" || name === "logon";
  $("tray-shift").hidden = !info.shift;
  $("task-window").textContent = info.task;
  scrollToTop();
}

/** Scroll the monitor's screen (and the page, on browsers that scroll it anyway) back to the top. */
export function scrollToTop() {
  const glass = $("glass-scroll");
  if (glass) glass.scrollTop = 0;
  window.scrollTo(0, 0);
}

export function currentScreen() {
  return current;
}

export function isScreenVisible(name) {
  return !$(`screen-${name}`).hidden;
}
