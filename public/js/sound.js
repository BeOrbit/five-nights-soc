/**
 * Sound effects, synthesized with the Web Audio API.
 *
 * There are no audio files: every sound is a short tone or a burst of noise
 * generated in the browser, so nothing needs licensing and nothing extra is downloaded.
 * Sound is off by default and only plays after the player turns it on.
 */

let enabled = false;
let ctx = null;

function audio() {
  if (!ctx) {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return null;
    ctx = new AudioCtx();
  }
  if (ctx.state === "suspended") ctx.resume();
  return ctx;
}

function tone(c, { freq, start = 0, length = 0.12, type = "sine", volume = 0.05, slideTo }) {
  const t = c.currentTime + start;
  const osc = c.createOscillator();
  const gain = c.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, t);
  if (slideTo) osc.frequency.exponentialRampToValueAtTime(slideTo, t + length);
  gain.gain.setValueAtTime(0.0001, t);
  gain.gain.exponentialRampToValueAtTime(volume, t + 0.01);
  gain.gain.exponentialRampToValueAtTime(0.0001, t + length);
  osc.connect(gain).connect(c.destination);
  osc.start(t);
  osc.stop(t + length + 0.02);
}

/** A burst of filtered white noise, like a TV between channels. */
function noise(c, { length = 0.25, volume = 0.03, freq = 2400 }) {
  const t = c.currentTime;
  const frames = Math.max(1, Math.floor(c.sampleRate * length));
  const buffer = c.createBuffer(1, frames, c.sampleRate);
  const samples = buffer.getChannelData(0);
  for (let i = 0; i < frames; i++) samples[i] = Math.random() * 2 - 1;
  const source = c.createBufferSource();
  source.buffer = buffer;
  const filter = c.createBiquadFilter();
  filter.type = "bandpass";
  filter.frequency.value = freq;
  filter.Q.value = 0.6;
  const gain = c.createGain();
  gain.gain.setValueAtTime(volume, t);
  gain.gain.exponentialRampToValueAtTime(0.0001, t + length);
  source.connect(filter).connect(gain).connect(c.destination);
  source.start(t);
  source.stop(t + length + 0.02);
}

const SOUNDS = {
  static: (c) => noise(c, { length: 0.22, volume: 0.025 }),
  staticLong: (c) => {
    noise(c, { length: 0.6, volume: 0.04, freq: 1800 });
    tone(c, { freq: 60, length: 0.5, type: "square", volume: 0.012 });
  },
  pager: (c) => {
    tone(c, { freq: 2100, length: 0.07, type: "square", volume: 0.025 });
    tone(c, { freq: 2100, start: 0.12, length: 0.07, type: "square", volume: 0.025 });
    tone(c, { freq: 2100, start: 0.24, length: 0.07, type: "square", volume: 0.025 });
  },
  alert: (c) => {
    tone(c, { freq: 880, length: 0.18, type: "square", volume: 0.03 });
    tone(c, { freq: 660, start: 0.2, length: 0.18, type: "square", volume: 0.03 });
    tone(c, { freq: 880, start: 0.4, length: 0.18, type: "square", volume: 0.03 });
  },
  flag: (c) => tone(c, { freq: 520, length: 0.06, type: "triangle", volume: 0.04 }),
  unflag: (c) => tone(c, { freq: 380, length: 0.06, type: "triangle", volume: 0.03 }),
  correct: (c) => {
    tone(c, { freq: 660, length: 0.1 });
    tone(c, { freq: 990, start: 0.09, length: 0.16 });
  },
  wrong: (c) => tone(c, { freq: 220, length: 0.28, type: "sawtooth", volume: 0.035, slideTo: 140 }),
  /* The desk phone. A warbling two-tone ring, the click of the handset, a dial tone. */
  ring: (c) => {
    for (let i = 0; i < 10; i++) {
      tone(c, { freq: i % 2 ? 480 : 440, start: i * 0.05, length: 0.05, type: "square", volume: 0.018 });
      tone(c, { freq: i % 2 ? 620 : 660, start: i * 0.05, length: 0.05, type: "sine", volume: 0.015 });
    }
    for (let i = 0; i < 10; i++) {
      tone(c, { freq: i % 2 ? 480 : 440, start: 0.6 + i * 0.05, length: 0.05, type: "square", volume: 0.018 });
    }
  },
  pickup: (c) => {
    noise(c, { length: 0.05, volume: 0.05, freq: 900 });
    tone(c, { freq: 140, start: 0.02, length: 0.08, type: "triangle", volume: 0.04 });
  },
  hangup: (c) => {
    tone(c, { freq: 180, length: 0.06, type: "triangle", volume: 0.05 });
    noise(c, { length: 0.08, volume: 0.04, freq: 700 });
    tone(c, { freq: 480, start: 0.3, length: 0.25, type: "sine", volume: 0.02 });
    tone(c, { freq: 620, start: 0.3, length: 0.25, type: "sine", volume: 0.02 });
  },
  dial: (c) => {
    const keys = [[697, 1336], [770, 1209], [770, 1209], [697, 1209]];
    keys.forEach(([lo, hi], i) => {
      tone(c, { freq: lo, start: i * 0.14, length: 0.09, volume: 0.025 });
      tone(c, { freq: hi, start: i * 0.14, length: 0.09, volume: 0.025 });
    });
  },
  ringback: (c) => {
    tone(c, { freq: 440, length: 0.9, volume: 0.02 });
    tone(c, { freq: 480, length: 0.9, volume: 0.02 });
  },
  /* Night 4's network map. */
  blocked: (c) => {
    tone(c, { freq: 160, length: 0.12, type: "square", volume: 0.035 });
    tone(c, { freq: 320, start: 0.06, length: 0.1, type: "triangle", volume: 0.03 });
  },
  breach: (c) => {
    noise(c, { length: 0.4, volume: 0.05, freq: 1200 });
    tone(c, { freq: 110, length: 0.6, type: "sawtooth", volume: 0.04, slideTo: 70 });
  },
  deploy: (c) => {
    tone(c, { freq: 440, length: 0.07, type: "triangle", volume: 0.035 });
    tone(c, { freq: 660, start: 0.08, length: 0.07, type: "triangle", volume: 0.035 });
    tone(c, { freq: 880, start: 0.16, length: 0.1, type: "triangle", volume: 0.035 });
  },
  clockOut: (c) => {
    tone(c, { freq: 523, length: 0.14 });
    tone(c, { freq: 659, start: 0.12, length: 0.14 });
    tone(c, { freq: 784, start: 0.24, length: 0.3 });
  },
};

export function setSoundEnabled(on) {
  enabled = on;
}

/**
 * Play a sound if sound effects are on. `always` plays it anyway; the phone
 * uses it so a call you can hear also rings, even with effects off.
 */
export function play(name, { always = false } = {}) {
  if ((!enabled && !always) || !SOUNDS[name]) return;
  try {
    const c = audio();
    if (c) SOUNDS[name](c);
  } catch {
    // Audio is a nice-to-have; never let it break the game.
  }
}
