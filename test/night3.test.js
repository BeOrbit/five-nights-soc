/**
 * Night 3 data and log-engine checks.
 *
 * Like Night 2, the plaintext answer key is NOT in the repo. It lives in
 * test/answer-key-night3.local.json (gitignored). Key checks are skipped
 * when it isn't there; everything else still runs.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { gradeResponse, sha256Hex } from "../public/js/answers.js";
import { buildLogs, parseQuery, runQuery, search, cluesForEvent, QueryError, base32 } from "../public/js/loghunt/logs.js";
import { loadNight } from "./helpers.js";

const data = loadNight(3);
const logs = buildLogs(data.logs);
const question = (id) => data.caseFile.find((q) => q.id === id);
const run = (text) => runQuery(logs.events, parseQuery(text, logs.fields));

const KEY_FILE = new URL("./answer-key-night3.local.json", import.meta.url);
const KEY = existsSync(KEY_FILE) ? JSON.parse(readFileSync(KEY_FILE, "utf8")) : null;
const needsKey = KEY ? {} : { skip: "no test/answer-key-night3.local.json (the plaintext key is kept out of git)" };

/* ---------- Answers are hashes only ---------- */

test("night3.json has no plaintext answers or verdicts, only hashes", () => {
  for (const q of data.caseFile) {
    assert.ok(Array.isArray(q.answerHashes) && q.answerHashes.length > 0, q.id);
    for (const h of q.answerHashes) assert.match(h, /^[0-9a-f]{64}$/, q.id);
    assert.equal(Object.hasOwn(q, "answer"), false, q.id);
    assert.equal(Object.hasOwn(q, "answers"), false, q.id);
  }
  for (const a of data.alerts) {
    assert.match(a.verdictHash, /^[0-9a-f]{64}$/, a.id);
    assert.equal(Object.hasOwn(a, "verdict"), false, a.id);
  }
});

test("the answer key covers every case-file question and alert", needsKey, () => {
  const ids = data.caseFile.map((q) => q.id).sort();
  assert.deepEqual(Object.keys(KEY.answers).sort(), ids);
  assert.deepEqual(Object.keys(KEY.wrong).sort(), ids);
  assert.deepEqual(Object.keys(KEY.alerts).sort(), data.alerts.map((a) => a.id).sort());
});

test("every answer in the key is graded correct", needsKey, async () => {
  for (const [id, answers] of Object.entries(KEY.answers)) {
    for (const answer of answers) {
      const result = await gradeResponse(question(id), answer);
      assert.equal(result.correct, true, `${id}: ${JSON.stringify(answer)}`);
    }
  }
});

test("decoy answers are graded wrong", needsKey, async () => {
  for (const [id, answers] of Object.entries(KEY.wrong)) {
    for (const answer of answers) {
      const result = await gradeResponse(question(id), answer);
      assert.equal(result.error, null, `${id}: ${JSON.stringify(answer)} should be valid input`);
      assert.equal(result.correct, false, `${id}: ${JSON.stringify(answer)}`);
    }
  }
});

test("alert verdicts match their hashes, and the other call doesn't", needsKey, async () => {
  for (const alert of data.alerts) {
    const right = KEY.alerts[alert.id];
    const other = right === "escalate" ? "close" : "escalate";
    assert.equal(await sha256Hex(`${alert.id}|${right}`), alert.verdictHash, alert.id);
    assert.notEqual(await sha256Hex(`${alert.id}|${other}`), alert.verdictHash, alert.id);
  }
});

test("the answers can be found in the logs", needsKey, () => {
  const { tunnelDomain, sender, firstLookup, handshakeLabel } = KEY.evidence;
  const tunnel = run(`source=dns domain=${tunnelDomain}`);
  assert.ok(tunnel.matched > 3000, "the tunnel is thousands of lookups");
  assert.ok(tunnel.rows.every((e) => e.fields.client === sender), "only one host sent them");
  assert.equal(tunnel.rows[0].fields.time, firstLookup);
  assert.equal(tunnel.rows[0].fields.day, "sat");
  assert.ok(tunnel.rows[0].fields.query.includes(handshakeLabel));
  // The handshake label is what the debrief says it is.
  assert.equal(base32("sys-update.tgz:412883"), handshakeLabel);
});

/* ---------- Config ---------- */

test("config holds the Night 3 difficulty numbers", () => {
  const { config } = data;
  assert.equal(config.minutesPerSearch, 6);
  assert.equal(((config.shiftEndHour - config.shiftStartHour) * 60) / config.minutesPerSearch, 60);
  assert.deepEqual(config.xp, { correctAnswer: 100, wrongAnswer: -100, cluePinned: 25, wrongPin: -10, alertRight: 50, alertWrong: -100, hint: -25 });
  assert.ok(config.maxPins >= data.clues.length, "enough pins for every clue");
});

test("max XP is 900: eight clues, five answers, four alerts", () => {
  const { xp } = data.config;
  assert.equal(data.clues.length * xp.cluePinned + data.caseFile.length * xp.correctAnswer + data.alerts.length * xp.alertRight, 900);
});

test("every alert arrives before the shift ends", () => {
  const minutes = (data.config.shiftEndHour - data.config.shiftStartHour) * 60;
  for (const a of data.alerts) assert.ok(a.at > 0 && a.at < minutes, a.id);
});

/* ---------- The logs ---------- */

test("the logs are big enough to hunt in", () => {
  assert.ok(logs.events.length > 8000, `${logs.events.length} events`);
  for (const source of Object.keys(data.logs.sources)) {
    assert.ok(logs.events.some((e) => e.source === source), source);
  }
});

test("events are in time order with stable ids", () => {
  for (let i = 1; i < logs.events.length; i++) {
    assert.ok(logs.events[i].ms >= logs.events[i - 1].ms, `event ${i} out of order`);
    assert.equal(logs.events[i].id, i);
  }
});

test("building the logs twice gives the same lines", () => {
  const again = buildLogs(data.logs);
  assert.equal(again.events.length, logs.events.length);
  for (const i of [0, 1234, 5000, logs.events.length - 1]) assert.equal(again.events[i].text, logs.events[i].text);
});

test("all IPs in the data and the generated logs are documentation or private addresses", () => {
  const seen = new Set(JSON.stringify(data).match(/\b\d{1,3}(\.\d{1,3}){3}\b/g) ?? []);
  for (const e of logs.events) for (const ip of e.text.match(/\b\d{1,3}(\.\d{1,3}){3}\b/g) ?? []) seen.add(ip);
  for (const ip of seen) {
    assert.ok(/^(203\.0\.113\.|198\.51\.100\.|192\.0\.2\.|10\.|127\.0\.0\.1$|0\.0\.0\.0$)/.test(ip), `real-looking IP: ${ip}`);
    assert.ok(ip.split(".").every((n) => Number(n) <= 255), `impossible IP: ${ip}`);
  }
});

test("domains in the logs are fictional", () => {
  const real = /\b(google|microsoft|amazon|facebook|cloudflare|apple|github)\.(com|net)\b/i;
  for (const e of logs.events) assert.doesNotMatch(e.text, real, e.text);
});

/* ---------- Clues ---------- */

test("every clue matches at least one event", () => {
  for (const clue of data.clues) {
    const hits = logs.events.filter((e) => cluesForEvent(e, [clue], logs.fields).length).length;
    assert.ok(hits > 0, `${clue.id} matches nothing`);
  }
});

test("every clue can be pinned from a search's first page of results", () => {
  const searches = {
    beacon: "source=proxy src=10.40.20.15",
    tasking: "source=proxy src=10.40.20.15 bytes_in>1000",
    blocked: "source=proxy action=blocked src=10.40.20.15",
    handshake: "source=dns client=10.40.20.15 type=TXT | head 5",
    tunnel: "source=dns domain=kstrl-cdn.net",
    upstream: "source=fw src=10.40.0.53 | sort -bytes_out",
    fin: "source=dns client=10.40.20.15 type=TXT | tail 5",
    block: "source=fw dst=203.0.113.47 action=DENY",
  };
  assert.deepEqual(Object.keys(searches).sort(), data.clues.map((c) => c.id).sort());
  const cap = data.config.resultRows;
  for (const [id, text] of Object.entries(searches)) {
    const result = run(text);
    assert.equal(result.kind, "events", text);
    const firstPage = result.rows.slice(0, cap);
    assert.ok(firstPage.some((e) => cluesForEvent(e, data.clues, logs.fields).includes(id)), `${id} not on the first page of: ${text}`);
  }
});

test("decoys aren't evidence", () => {
  const decoys = [
    "source=dns client=10.40.30.22 domain=pixl-trk-adnet.com",
    "source=proxy src=10.40.12.31 method=POST",
    "source=fw dport=873",
  ];
  for (const text of decoys) {
    const result = run(text);
    assert.ok(result.rows.length > 0, `${text} finds nothing`);
    for (const e of result.rows) assert.deepEqual(cluesForEvent(e, data.clues, logs.fields), [], `${text}: ${e.text}`);
  }
});

test("each alert's check search runs and returns something", () => {
  for (const a of data.alerts) {
    const result = run(a.check);
    assert.ok(result.rows.length > 0, `${a.id}: ${a.check}`);
  }
  for (const text of data.logs.examples) assert.ok(run(text).rows.length > 0, text);
});

test("the debrief timeline points at real clues", () => {
  const clueIds = new Set(data.clues.map((c) => c.id));
  const { timeline, decode, recommendations, nextNight } = data.debrief;
  assert.ok(timeline.length > 0 && recommendations.length > 0 && typeof nextNight === "string");
  for (const step of timeline) if (step.clue) assert.ok(clueIds.has(step.clue), step.clue);
  for (const id of clueIds) assert.ok(timeline.some((s) => s.clue === id), `${id} missing from the timeline`);
  assert.ok(clueIds.has(decode.clue));
});

/* ---------- Query language ---------- */

test("field searches, comparisons, and wildcards", () => {
  const txt = run("source=dns type=TXT");
  assert.ok(txt.rows.length > 3000 && txt.rows.every((e) => e.fields.type === "TXT"));
  const big = run("source=fw bytes_out>1000000");
  assert.ok(big.rows.length > 0 && big.rows.every((e) => Number(e.fields.bytes_out) > 1000000));
  const late = run("source=dns day=sat time>=02:40 time<02:41");
  assert.ok(late.rows.length > 0 && late.rows.every((e) => e.fields.time >= "02:40" && e.fields.time < "02:41"));
  const wild = run("source=dns query=fin.*");
  assert.equal(wild.rows.length, 1);
});

test("NOT, phrases, and bare words", () => {
  const all = run("source=proxy src=10.40.20.15").rows.length;
  const notBlocked = run("source=proxy src=10.40.20.15 NOT action=blocked").rows.length;
  const blocked = run("source=proxy src=10.40.20.15 action=blocked").rows.length;
  assert.equal(notBlocked + blocked, all);
  assert.ok(run('"block-ir-0047"').rows.length > 0);
  assert.ok(run("parcelbin").rows.length > 0);
});

test("pipes: count by, sort, dedup, head, tail", () => {
  const counted = run("source=dns day=sat time>=02:00 time<03:00 | count by client");
  assert.equal(counted.kind, "table");
  assert.deepEqual(counted.columns, ["client", "count"]);
  assert.equal(counted.rows[0].client, "10.40.20.15", "the busiest client is first");
  const sorted = run("source=fw | sort -bytes_out | head 3");
  assert.equal(sorted.rows.length, 3);
  assert.ok(Number(sorted.rows[0].fields.bytes_out) >= Number(sorted.rows[2].fields.bytes_out));
  const deduped = run("source=dns client=10.40.30.22 | dedup domain");
  assert.equal(new Set(deduped.rows.map((e) => e.fields.domain)).size, deduped.rows.length);
  const tail = run("source=dns domain=kstrl-cdn.net | tail 1");
  assert.match(tail.rows[0].fields.query, /^fin\./);
});

test("bad searches say what's wrong instead of running", () => {
  const bad = ["sorce=dns", "source=dns | count by nothere", "a OR b", "source=dns | frobnicate", "source=dns | head x", '"unclosed', "| head 1 | head 1 | head 1 | head 1 | head 1 | head 1 | head 1"];
  for (const text of bad) {
    assert.throws(() => parseQuery(text, logs.fields), QueryError, text);
  }
  assert.throws(() => parseQuery("sorce=dns", logs.fields), /There's no field called sorce/);
});

test("search() is the one-call version", () => {
  const result = search(logs, "source=dns query=hi.*");
  assert.equal(result.rows.length, 1);
});
