/**
 * The desk phone: incoming and outgoing calls with a voice, subtitles, and a
 * transcript.
 *
 * A call is plain data (see data/calls.json and the calls in
 * data/night4.json): who's calling, the caller ID text, a voice to look for,
 * and the lines. The browser's built-in speech (speechSynthesis) reads each
 * line; there are no audio files and nothing is sent anywhere. If the
 * browser has no voices, or "Phone call voices" is off, the subtitles run
 * on a timer instead, so every call works muted.
 *
 *   placeCall(call, options) opens the phone and resolves when it's closed:
 *     { answered, choice, hungUp }
 *   options.replay   plays it as a saved voicemail (no choices).
 *
 * Lines may carry `say`, a spelling for the voice only (so "203.0.113.47"
 * is read as words); the subtitle always shows `text`. `pause` adds a beat
 * after a line, in milliseconds.
 *
 * Every string reaches the page through textContent.
 */

import { $, el } from "./ui.js";
import { play } from "./sound.js";
import { motionOK, voiceOK, setVoice } from "./settings.js";

const MS_PER_CHAR = 58; // reading pace when there's no voice
const RING_EVERY_MS = 3000;

let current = null;
let voices = [];

const synth = () => (typeof window !== "undefined" && "speechSynthesis" in window ? window.speechSynthesis : null);

function loadVoices() {
  const s = synth();
  if (!s) return;
  try {
    voices = s.getVoices().filter((v) => /^en(-|_|$)/i.test(v.lang));
  } catch {
    voices = [];
  }
}

/** The first preferred voice this browser has, else any English voice, else none (subtitles only). */
export function pickVoice(prefer = [], available = voices) {
  for (const name of prefer) {
    const match = available.find((v) => v.name === name) ?? available.find((v) => v.name.includes(name));
    if (match) return match;
  }
  return available.find((v) => v.default) ?? available[0] ?? null;
}

/** About how long a line takes to read or say, in ms. */
export function lineDuration(text, rate = 1) {
  return Math.round((text.length * MS_PER_CHAR) / Math.max(0.5, rate)) + 400;
}

export function isOnCall() {
  return current !== null;
}

/* ---------- Waveform ---------- */

const wave = { level: 0, frame: 0, talking: false, bars: [] };

function drawWave() {
  const canvas = $("phone-wave");
  const ctx = canvas?.getContext?.("2d");
  if (!ctx) return;
  const { width, height } = canvas;
  const count = 36;
  if (wave.bars.length !== count) wave.bars = Array.from({ length: count }, () => 0.05);
  if (wave.talking && Math.random() < 0.35) wave.level = Math.max(wave.level, 0.45 + Math.random() * 0.55);
  wave.level *= 0.9;
  ctx.clearRect(0, 0, width, height);
  const gap = 3;
  const w = (width - gap * (count - 1)) / count;
  for (let i = 0; i < count; i++) {
    const target = wave.talking ? wave.level * (0.25 + 0.75 * Math.abs(Math.sin(i * 0.7 + wave.frame * 0.21))) * (0.6 + Math.random() * 0.4) : 0.05;
    wave.bars[i] += (target - wave.bars[i]) * 0.35;
    const h = Math.max(2, wave.bars[i] * height);
    ctx.fillStyle = wave.talking ? "#c8922e" : "#5b564b";
    ctx.fillRect(i * (w + gap), (height - h) / 2, w, h);
  }
  wave.frame += 1;
}

function startWave() {
  stopWave();
  if (!motionOK()) {
    drawStaticWave();
    return;
  }
  const loop = () => {
    drawWave();
    if (current) current.waveRaf = requestAnimationFrame(loop);
  };
  if (current) current.waveRaf = requestAnimationFrame(loop);
}

function stopWave() {
  if (current?.waveRaf) cancelAnimationFrame(current.waveRaf);
  if (current) current.waveRaf = 0;
}

/** With reduce motion the wave is a still picture that only changes between lines. */
function drawStaticWave() {
  wave.level = wave.talking ? 0.7 : 0;
  wave.bars = [];
  drawWave();
}

function setTalking(on) {
  wave.talking = on;
  if (on) wave.level = 1;
  if (!motionOK()) drawStaticWave();
  $("phone-set")?.classList.toggle("is-talking", on);
}

/* ---------- Screen parts ---------- */

function setStatus(text) {
  $("phone-status").textContent = text;
}

function setLcd(text) {
  $("phone-lcd-name").textContent = text;
}

function startTimer() {
  const started = Date.now();
  const tick = () => {
    const s = Math.floor((Date.now() - started) / 1000);
    $("phone-lcd-time").textContent = `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
  };
  tick();
  current.timer = setInterval(tick, 1000);
}

function showButtons({ answer = false, talking = false, close = false } = {}) {
  const replay = current?.options.replay === true;
  $("phone-answer").hidden = !answer;
  $("phone-next").hidden = !talking;
  $("phone-hangup").hidden = replay || !(talking || answer);
  $("phone-hangup").textContent = answer ? "Don't answer" : "Hang up";
  $("phone-stop").hidden = !(replay && talking);
  $("phone-close").hidden = !close;
}

function updateVoiceButton() {
  const on = voiceOK();
  const button = $("phone-voice");
  button.setAttribute("aria-pressed", String(on));
  button.textContent = on ? "Voice on" : "Voice off";
  const note = $("phone-note");
  if (on && !synth()) note.textContent = "This browser can't speak, so the call plays as subtitles.";
  else if (on && synth() && !voices.length) note.textContent = "No voices found yet. The call plays as subtitles until your browser loads some.";
  else note.textContent = on ? "" : "Voice is off. Subtitles only.";
}

function addTranscript(who, text) {
  $("phone-transcript").append(el("li", {}, [el("span", { className: "phone-t-who", text: `${who}: ` }), text]));
}

/* ---------- Speaking one line ---------- */

/**
 * Show and (if voice is on) speak one line. Resolves when it's done, or as
 * soon as the player skips it.
 */
function sayLine(line, call) {
  return new Promise((resolve) => {
    const rate = call.voice?.rate ?? 1;
    const text = line.text;
    const typed = $("phone-sub-text");
    $("phone-sub-who").textContent = line.who ?? call.caller;
    $("phone-sub-live").textContent = `${line.who ?? call.caller}: ${text}`;
    typed.textContent = motionOK() ? "" : text;
    addTranscript(line.who ?? call.caller, text);

    let done = false;
    let shown = 0;
    const timers = [];
    const reveal = (n) => {
      shown = Math.max(shown, Math.min(text.length, n));
      if (motionOK()) typed.textContent = text.slice(0, shown);
    };
    const finish = () => {
      if (done) return;
      done = true;
      timers.forEach(clearTimeout);
      clearInterval(typing);
      reveal(text.length);
      setTalking(false);
      const s = synth();
      if (s && current?.speaking) {
        current.speaking = false;
        try {
          s.cancel();
        } catch {
          // ignore
        }
      }
      resolve();
    };
    current.skip = finish;
    setTalking(true);

    const duration = lineDuration(text, rate);
    // Typing runs on a timer; spoken word boundaries push it ahead when the voice is faster.
    const step = Math.max(12, duration / Math.max(1, text.length));
    const typing = motionOK() ? setInterval(() => reveal(shown + 1), step) : 0;

    const s = synth();
    const voice = voiceOK() && s ? pickVoice(call.voice?.prefer) : null;
    if (voice || (voiceOK() && s && !voices.length)) {
      try {
        const u = new SpeechSynthesisUtterance(line.say ?? text);
        if (voice) {
          u.voice = voice;
          u.lang = voice.lang;
        } else u.lang = "en-US";
        u.rate = rate;
        u.pitch = call.voice?.pitch ?? 1;
        u.onboundary = () => {
          wave.level = 1;
        };
        u.onend = finish;
        u.onerror = () => timers.push(setTimeout(finish, 200));
        s.cancel();
        current.speaking = true;
        s.speak(u);
        // Some browsers never fire onend; never let a call hang.
        timers.push(setTimeout(finish, duration * 2 + 3000));
        return;
      } catch {
        // Fall through to subtitles on a timer.
      }
    }
    timers.push(setTimeout(finish, duration));
  });
}

function wait(ms) {
  return new Promise((resolve) => {
    if (!current) return resolve();
    const t = setTimeout(resolve, ms);
    current.skipPause = () => {
      clearTimeout(t);
      resolve();
    };
  });
}

async function sayLines(lines, call) {
  for (const line of lines) {
    if (!current || current.hungUp) return;
    await sayLine(line, call);
    if (!current || current.hungUp) return;
    await wait(line.pause ?? 450);
  }
}

/* ---------- Choices ---------- */

function askChoice(call) {
  return new Promise((resolve) => {
    const box = $("phone-choices");
    const buttons = call.choices.map((c) => {
      const b = el("button", { className: "btn phone-choice", text: c.label, attrs: { type: "button" } });
      b.dataset.choice = c.id;
      b.addEventListener("click", () => {
        box.hidden = true;
        box.replaceChildren();
        addTranscript("You", c.label);
        resolve(c.id);
      });
      return b;
    });
    box.replaceChildren(...buttons);
    box.hidden = false;
    setStatus("Your move");
    $("phone-next").hidden = true;
    current.resolveChoice = resolve;
    buttons[0]?.focus();
  });
}

/* ---------- Ringing and answering ---------- */

function ring(call) {
  const set = $("phone-set");
  set.classList.toggle("is-ringing", motionOK());
  $("phone-light-1").classList.add("is-blinking");
  play("ring", { always: voiceOK() });
  current.ringTimer = setInterval(() => play("ring", { always: voiceOK() }), RING_EVERY_MS);
  setStatus(call.outgoing ? "Dialing" : "Ringing");
}

function stopRinging() {
  clearInterval(current.ringTimer);
  $("phone-set").classList.remove("is-ringing");
  $("phone-light-1").classList.remove("is-blinking");
}

function waitForAnswer() {
  return new Promise((resolve) => {
    current.answer = resolve;
  });
}

async function connect(call) {
  stopRinging();
  if (!current) return;
  $("phone-set").classList.add("is-offhook");
  $("phone-light-1").classList.add("is-on");
  play("pickup", { always: voiceOK() });
  setStatus(current.options.replay ? "Playing" : "Connected");
  startTimer();
  showButtons({ talking: true });
  startWave();
  $("phone-next").focus();
}

function endCall(statusText) {
  if (!current) return;
  stopWave();
  setTalking(false);
  clearInterval(current.timer);
  clearInterval(current.ringTimer);
  const s = synth();
  try {
    s?.cancel();
  } catch {
    // ignore
  }
  $("phone-set").classList.remove("is-offhook", "is-ringing", "is-talking");
  $("phone-light-1").classList.remove("is-on", "is-blinking");
  $("phone-choices").hidden = true;
  setStatus(statusText);
  if (!current.options.replay) play("hangup", { always: voiceOK() });
  showButtons({ close: true });
  $("phone-close").focus();
}

/**
 * Ring the phone. Resolves when the player closes it, with
 * { answered, choice, hungUp }. Only one call at a time; a second call
 * waits for the first to finish.
 */
export async function placeCall(call, options = {}) {
  while (current) await current.closed;
  const dialog = $("phone-dialog");
  if (!dialog) return { answered: false, choice: null, hungUp: false };
  loadVoices();

  let closedResolve;
  const closed = new Promise((r) => {
    closedResolve = r;
  });
  current = {
    call,
    options,
    closed,
    closedResolve,
    result: { answered: false, choice: null, hungUp: false },
    timer: 0,
    ringTimer: 0,
    waveRaf: 0,
  };
  const me = current;

  $("phone-kicker").textContent = options.replay ? "Voicemail" : call.outgoing ? "Outgoing call" : "Incoming call";
  $("phone-title").textContent = call.caller;
  $("phone-role").textContent = [call.role, call.number].filter(Boolean).join(" · ");
  setLcd(call.lcd ?? call.caller.toUpperCase());
  $("phone-lcd-time").textContent = "00:00";
  $("phone-sub-who").textContent = "";
  $("phone-sub-text").textContent = options.replay ? "Press Play to hear the message." : call.outgoing ? "" : "Pick up to hear who it is.";
  $("phone-sub-live").textContent = "";
  $("phone-transcript").replaceChildren();
  $("phone-choices").hidden = true;
  $("phone-answer").textContent = options.replay ? "Play" : "Answer";
  updateVoiceButton();
  wave.talking = false;
  wave.bars = [];
  drawWave();
  showButtons({ answer: !call.outgoing });
  if (!dialog.open) dialog.showModal();

  if (call.outgoing) {
    setStatus("Dialing");
    play("dial", { always: voiceOK() });
    $("phone-set").classList.add("is-offhook");
    showButtons({});
    await wait(700);
    play("ringback", { always: voiceOK() });
    setStatus("Ringing");
    await wait(1800);
  } else if (options.replay) {
    setStatus("Saved message");
    $("phone-answer").focus();
    await waitForAnswer();
  } else {
    ring(call);
    $("phone-answer").focus();
    await waitForAnswer();
  }
  if (current !== me || me.hungUp) return finishAndWait(me);

  me.result.answered = true;
  await connect(call);
  await sayLines(call.lines, call);

  if (!me.hungUp && call.choices?.length && !options.replay) {
    const choice = await askChoice(call);
    if (!me.hungUp) {
      me.result.choice = choice;
      showButtons({ talking: true });
      const outcome = call.outcomes?.[choice];
      if (outcome?.lines?.length) await sayLines(outcome.lines, call);
      if (!me.hungUp) endCall(outcome?.status ?? "Call ended");
    }
  } else if (!me.hungUp) {
    endCall(options.replay ? "End of message" : `${call.caller.split(" ")[0]} hung up`);
  }
  return finishAndWait(me);
}

async function finishAndWait(me) {
  await me.closed;
  return me.result;
}

/* ---------- Buttons ---------- */

function hangUp() {
  if (!current) return;
  current.hungUp = true;
  current.result.hungUp = true;
  current.skip?.();
  current.skipPause?.();
  if (current.answer) current.answer();
  if (current.resolveChoice) current.resolveChoice(null);
  endCall(current.result.answered ? "You hung up" : "You let it go");
}

function close() {
  const me = current;
  if (!me) return;
  if (!$("phone-close").hidden || me.hungUp) {
    current = null;
    $("phone-dialog").close();
    me.closedResolve?.();
  }
}

export function initPhone() {
  const dialog = $("phone-dialog");
  if (!dialog) return;
  loadVoices();
  const s = synth();
  if (s && "onvoiceschanged" in s) s.addEventListener?.("voiceschanged", () => {
    loadVoices();
    if (current) updateVoiceButton();
  });

  $("phone-answer").addEventListener("click", () => current?.answer?.());
  $("phone-next").addEventListener("click", () => {
    current?.skip?.();
    current?.skipPause?.();
  });
  $("phone-hangup").addEventListener("click", hangUp);
  $("phone-stop").addEventListener("click", hangUp);
  $("phone-voice").addEventListener("click", () => {
    setVoice(!voiceOK());
    updateVoiceButton();
    if (!voiceOK()) {
      try {
        synth()?.cancel();
      } catch {
        // ignore
      }
    }
  });
  $("phone-close").addEventListener("click", close);
  // Escape hangs up (or closes a finished call) instead of leaving a call running behind a closed dialog.
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    if (!current) return;
    if (!$("phone-close").hidden) close();
    else hangUp();
  });
  dialog.addEventListener("close", () => {
    // The close event is queued, so it can arrive after the next call has already
    // reopened the dialog. Only end a call if the dialog is really shut.
    if (current && !dialog.open) {
      const me = current;
      current = null;
      me.closedResolve?.();
    }
  });
}
