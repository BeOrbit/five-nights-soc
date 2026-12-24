/**
 * Calls outside a single night: Rhea's welcome call the first time you
 * start Night 1, and the desktop's Voicemail, which replays any call
 * you've picked up before.
 *
 * The scripts live in data/calls.json. Nights can add their own calls to
 * Voicemail with registerCall() (Night 4 adds Rhea's handoff call).
 */

import { $, el } from "./ui.js";
import { heardCalls, markCallHeard } from "./storage.js";
import { placeCall, isOnCall } from "./phone.js";

const DATA_URL = "data/calls.json";
const book = new Map(); // id -> call

function validCall(call) {
  return (
    call &&
    typeof call.id === "string" &&
    typeof call.caller === "string" &&
    Array.isArray(call.lines) &&
    call.lines.length > 0 &&
    call.lines.every((l) => typeof l.text === "string" && l.text.length > 0)
  );
}

/** Add a call that Voicemail can replay once it's been heard. */
export function registerCall(call) {
  if (validCall(call)) book.set(call.id, call);
}

export async function loadCalls() {
  const response = await fetch(DATA_URL, { headers: { Accept: "application/json" } });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const data = await response.json();
  for (const call of Object.values(data?.calls ?? {})) registerCall(call);
  renderVoicemail();
}

/**
 * Ring a call the first time only. Resolves when the phone closes
 * (straight away if it was heard before, or isn't loaded).
 */
export async function ringFirstTime(id) {
  const call = book.get(id);
  if (!call || heardCalls().has(id) || isOnCall()) return null;
  const result = await placeCall(call);
  // Picked up or not, it's in Voicemail now and won't ring again.
  markCallHeard(id);
  renderVoicemail();
  return result;
}

/** Remember a call that a night played itself, so Voicemail lists it. */
export function noteHeard(id) {
  markCallHeard(id);
  renderVoicemail();
}

/* ---------- Voicemail ---------- */

function savedCalls() {
  const heard = heardCalls();
  return [...book.values()].filter((call) => heard.has(call.id) && call.replayTitle);
}

function renderVoicemail() {
  const list = $("vm-list");
  if (!list) return;
  const calls = savedCalls();
  list.replaceChildren(
    ...calls.map((call) => {
      const button = el("button", { className: "btn vm-play", text: "Play", attrs: { type: "button", "aria-label": `Play: ${call.replayTitle}, from ${call.caller}` } });
      button.addEventListener("click", () => {
        $("voicemail-dialog").close();
        placeCall(call, { replay: true });
      });
      return el("li", { className: "vm-item" }, [
        el("div", { className: "vm-text" }, [el("p", { className: "vm-title", text: call.replayTitle }), el("p", { className: "vm-from dim small", text: `${call.caller}${call.role ? `, ${call.role}` : ""}` })]),
        button,
      ]);
    }),
  );
  $("vm-empty").hidden = calls.length > 0;
  const count = $("vm-count");
  if (count) {
    count.textContent = String(calls.length);
    count.hidden = calls.length === 0;
  }
}

export function initVoicemail() {
  const dialog = $("voicemail-dialog");
  if (!dialog) return;
  $("icon-voicemail").addEventListener("click", () => {
    renderVoicemail();
    dialog.showModal();
  });
  $("vm-close").addEventListener("click", () => dialog.close());
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) dialog.close();
  });
}

/** After "Reset progress", heard calls are forgotten too. */
export function onProgressReset() {
  renderVoicemail();
}
