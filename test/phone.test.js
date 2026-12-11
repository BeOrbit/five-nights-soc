/**
 * The desk phone: voice picking, line timing and the shared calls file.
 * The phone itself needs a browser; test/night4-play.mjs plays a whole
 * night (calls included) in jsdom.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { pickVoice, lineDuration } from "../public/js/phone.js";

const calls = JSON.parse(readFileSync(new URL("../public/data/calls.json", import.meta.url), "utf8")).calls;
const night4 = JSON.parse(readFileSync(new URL("../public/data/night4.json", import.meta.url), "utf8"));

const voices = [
  { name: "Google UK English Male", lang: "en-GB" },
  { name: "Microsoft Aria Online (Natural) - English (United States)", lang: "en-US", default: true },
  { name: "Samantha", lang: "en-US" },
];

test("pickVoice takes the first preferred voice the browser has", () => {
  assert.equal(pickVoice(["Samantha", "Microsoft Aria Online"], voices).name, "Samantha");
  assert.equal(pickVoice(["Nobody", "Microsoft Aria Online"], voices).name, voices[1].name); // partial name match
});

test("pickVoice falls back to the default voice, then any voice, then none", () => {
  assert.equal(pickVoice(["Nobody"], voices).name, voices[1].name);
  assert.equal(pickVoice(["Nobody"], [voices[0]]).name, voices[0].name);
  assert.equal(pickVoice(["Nobody"], []), null);
});

test("lineDuration grows with the text and shrinks with the speaking rate", () => {
  assert.ok(lineDuration("a longer line of speech") > lineDuration("short"));
  assert.ok(lineDuration("same text", 1.5) < lineDuration("same text", 1));
  assert.ok(lineDuration("") > 0);
});

test("every call has what the phone shows and says", () => {
  const all = [...Object.values(calls), ...Object.values(night4.calls)];
  for (const call of all) {
    assert.match(call.id, /^[a-z0-9-]{1,40}$/, "id fits the saved-call format");
    assert.ok(call.caller && call.lcd && call.lines.length, call.id);
    assert.ok(call.lcd.length <= 24, `${call.id}: LCD text fits`);
    for (const line of call.lines) assert.equal(typeof line.text, "string");
  }
  const replayable = all.filter((c) => c.replayTitle);
  assert.ok(replayable.some((c) => c.id === "welcome"), "the welcome call can be replayed from Voicemail");
});

test("call ids are unique across the shared file and Night 4", () => {
  const ids = [...Object.values(calls), ...Object.values(night4.calls)].map((c) => c.id);
  assert.equal(new Set(ids).size, ids.length);
});

test("no call names a real company or a game character", () => {
  const all = JSON.stringify([calls, night4.calls]).toLowerCase();
  for (const word of ["freddy", "fazbear", "phone guy", "comptia", "security+"]) assert.ok(!all.includes(word), word);
});
