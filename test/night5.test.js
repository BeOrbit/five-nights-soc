/**
 * Night 5 checks: the incident rules engine, and that the finale's data is a
 * fair puzzle (every attack can be stopped by a step the evidence points to,
 * each trap does what its explanation says, and every answer can be found).
 *
 * The plaintext key (email verdicts, which actions are right, the call, the
 * case file) lives in test/answer-key-night5.local.json, which is
 * gitignored. Key checks skip when it isn't there.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { sha256Hex } from "../public/js/answers.js";
import { createShell, matchClues } from "../public/js/terminal/shell.js";
import { buildLogs, search, cluesForEvent, isoMs } from "../public/js/loghunt/logs.js";
import { actionKey, actionHash, gradeAction, rightGroupFor, waveOutcome, brokenServices, firewallContains, maxPossibleXp, breached } from "../public/js/incident/engine.js";
import { loadNight } from "./helpers.js";

const data = loadNight(5);
const fwById = new Map(data.firewall.cards.map((c) => [c.id, c]));
const rules = (ids) => ids.map((id) => fwById.get(id));
const wave = (id) => data.waves.find((w) => w.id === id);
const done = async (...pairs) => new Set(await Promise.all(pairs.map(([k, t]) => actionHash(k, t))));
const START = rules(data.firewall.start);
const logs = buildLogs(data.logs);
const shiftStart = isoMs(`${data.shiftDate}T00:00:00`);

const KEY_FILE = new URL("./answer-key-night5.local.json", import.meta.url);
const KEY = existsSync(KEY_FILE) ? JSON.parse(readFileSync(KEY_FILE, "utf8")) : null;
const needsKey = KEY ? {} : { skip: "no test/answer-key-night5.local.json (the plaintext key is kept out of git)" };

/* ---------- Engine ---------- */

test("actionKey normalizes targets and refuses junk", () => {
  assert.equal(actionKey("disable", "  TBell "), "n5|disable|tbell");
  assert.equal(actionKey("quarantine", "/var/tmp/.kfc/"), "n5|quarantine|/var/tmp/.kfc");
  assert.equal(actionKey("block", "*.Example.NET."), "n5|block|example.net");
  assert.equal(actionKey("reboot", "kl-fs-01"), null);
  assert.equal(actionKey("disable", ""), null);
  assert.equal(actionKey("disable", "tbell; rm -rf /"), null);
  assert.equal(actionKey("quarantine", "x".repeat(200)), null);
});

test("breached at the strike limit, not before", () => {
  assert.equal(breached(2, 3), false);
  assert.equal(breached(3, 3), true);
});

test("max XP adds up from the config and data", () => {
  const { xp } = data.config;
  const expected =
    data.emails.length * xp.emailRight +
    data.waves.filter((w) => !w.conditional).length * xp.waveBlocked +
    xp.callRight +
    (data.actions.rightGroups.length + 1) * xp.actionRight +
    data.caseFile.length * xp.correctAnswer +
    (data.terminal.clues.length + data.logClues.length) * xp.clueFound +
    xp.survived +
    xp.servicesAllUp;
  assert.equal(maxPossibleXp(data), expected);
  assert.equal(maxPossibleXp(data), 2300);
});

/* ---------- Firewall ---------- */

test("the starting firewall lets the attacker reach the VPN, and breaks nothing", () => {
  assert.equal(firewallContains(START, data.firewall.flows), false);
  assert.deepEqual(brokenServices({ rules: START, flows: data.firewall.flows, services: data.services, done: new Set() }), []);
});

test("a /32 block above vpn-in contains the attacker without breaking business", () => {
  assert.equal(firewallContains(rules(["block-66", "web-in", "vpn-in", "block-n4"]), data.firewall.flows), true);
  assert.equal(firewallContains(rules(["web-in", "block-66", "vpn-in", "block-n4"]), data.firewall.flows), true);
});

test("first match wins: the same block below vpn-in does nothing", () => {
  assert.equal(firewallContains(rules(["web-in", "vpn-in", "block-66", "block-n4"]), data.firewall.flows), false);
});

test("the firewall traps break the business they say they break", () => {
  const broken = (ids) => brokenServices({ rules: rules(ids), flows: data.firewall.flows, services: data.services, done: new Set() }).map((b) => b.id);
  assert.deepEqual(broken(["block-192", "web-in", "vpn-in"]), ["b-web"]);
  assert.deepEqual(broken(["vpn-off", "web-in", "vpn-in"]), ["b-vpn"]);
  assert.equal(firewallContains(rules(["allow-any", "block-66", "web-in", "vpn-in"]), data.firewall.flows), false);
});

/* ---------- Waves ---------- */

test("with nothing done, every scheduled attack gets through", async () => {
  for (const w of data.waves.filter((x) => !x.conditional)) {
    assert.equal(waveOutcome(w, { done: new Set(), rules: START }).blocked, false, w.id);
  }
});

test("the open VPN session is stopped by disabling, ending sessions, or the firewall", async () => {
  const w = wave("w-ssh");
  assert.equal(waveOutcome(w, { done: await done(["disable", "tbell"]), rules: START }).blocked, true);
  assert.equal(waveOutcome(w, { done: await done(["kill", "tbell"]), rules: START }).blocked, true);
  const fw = waveOutcome(w, { done: new Set(), rules: rules(["block-66", "web-in", "vpn-in"]) });
  assert.deepEqual([fw.blocked, fw.by, fw.stopAt], [true, "firewall", "fw"]);
  assert.equal(waveOutcome(w, { done: await done(["disable", "dprice"]), rules: START }).blocked, false);
});

test("the second phishing wave needs a domain block, not a purge", async () => {
  const w = wave("w-lure");
  assert.equal(waveOutcome(w, { done: await done(["purge", "n5-m1"]), rules: START }).blocked, false);
  assert.equal(waveOutcome(w, { done: await done(["block", "harborpoint-fuel.co"]), rules: START }).blocked, true);
  assert.equal(waveOutcome(w, { done: await done(["block", "kestrel-sso.net"]), rules: START }).blocked, true);
  assert.equal(waveOutcome(w, { done: await done(["block", "harborpointfuel.com"]), rules: START }).blocked, false);
});

test("the 4 AM ransomware is only stopped by removing the payload", async () => {
  const w = wave("w-kcrypt");
  for (const pair of [["disable", "tbell"], ["kill", "tbell"], ["isolate", "kl-fs-01"]]) {
    assert.equal(waveOutcome(w, { done: await done(pair), rules: rules(["block-66", "web-in", "vpn-in"]) }).blocked, false, pair.join(" "));
  }
  assert.equal(waveOutcome(w, { done: await done(["quarantine", "/var/tmp/.kfc/kcrypt"]), rules: START }).blocked, true);
  assert.equal(waveOutcome(w, { done: await done(["quarantine", "/var/tmp/.kfc/"]), rules: START }).blocked, true);
  assert.equal(waveOutcome(w, { done: await done(["quarantine", "/var/tmp/.kfc/READ_ME_KESTREL.txt"]), rules: START }).blocked, false);
});

test("the mail forward survives a disabled account; only removing the rule stops it", async () => {
  const w = wave("w-forward");
  assert.equal(waveOutcome(w, { done: await done(["disable", "tbell"], ["kill", "tbell"]), rules: START }).blocked, false);
  assert.equal(waveOutcome(w, { done: await done(["rules", "tbell"]), rules: START }).blocked, true);
});

test("the full response stops every scheduled attack", async () => {
  const all = await done(["disable", "tbell"], ["kill", "tbell"], ["rules", "tbell"], ["quarantine", "/var/tmp/.kfc/kcrypt"], ["block", "harborpoint-fuel.co"], ["block", "kestrel-sso.net"], ["purge", "n5-m1"]);
  const fw = rules(["block-66", "web-in", "vpn-in", "block-n4"]);
  for (const w of data.waves) assert.equal(waveOutcome(w, { done: all, rules: fw }).blocked, true, w.id);
  assert.deepEqual(brokenServices({ rules: fw, flows: data.firewall.flows, services: data.services, done: all }), []);
});

test("the call's trap re-enables tbell, and only the firewall or a second disable stops the follow-up", async () => {
  const enable = data.calls.vish.outcomes.enable.effect;
  assert.deepEqual(enable.undo, [await actionHash("disable", "tbell")]);
  const w = wave(enable.triggers);
  assert.ok(w.conditional && w.delay > 0);
  assert.equal(waveOutcome(w, { done: new Set(), rules: START }).blocked, false);
  assert.equal(waveOutcome(w, { done: new Set(), rules: rules(["block-66", "web-in", "vpn-in"]) }).blocked, true);
});

/* ---------- Services ---------- */

test("isolating the file server breaks finance in the morning", async () => {
  const broken = brokenServices({ rules: START, flows: data.firewall.flows, services: data.services, done: await done(["isolate", "kl-fs-01"]) });
  assert.deepEqual(broken.map((b) => b.id), ["s-fs"]);
});

/* ---------- Key checks ---------- */

test("email verdicts match the key, and the queue is balanced", needsKey, async () => {
  for (const m of data.emails) assert.equal(await sha256Hex(`${m.id}|${KEY.emails[m.id]}`), m.verdictHash, m.id);
  const counts = Object.values(KEY.emails).reduce((acc, v) => ({ ...acc, [v]: (acc[v] ?? 0) + 1 }), {});
  assert.deepEqual(counts, { phishing: 4, legitimate: 4 });
});

test("every action in the key grades the way the key says", needsKey, async () => {
  for (const grade of ["right", "ok", "unneeded", "wrong"]) {
    for (const [k, t] of KEY.actions[grade]) assert.equal(gradeAction(await actionHash(k, t), data.actions), grade, `${k} ${t}`);
  }
  assert.equal(gradeAction(await actionHash("kill", "dprice"), data.actions), "none");
});

test("the two quarantine answers pay once, as one step", needsKey, async () => {
  const a = rightGroupFor(await actionHash("quarantine", "/var/tmp/.kfc/kcrypt"), data.actions);
  const b = rightGroupFor(await actionHash("quarantine", "/var/tmp/.kfc"), data.actions);
  assert.notEqual(a, null);
  assert.equal(a, b);
  assert.equal(data.actions.rightGroups.length, 7);
});

test("every wrong action breaks something or says why it hurt", needsKey, async () => {
  for (const [k, t] of KEY.actions.wrong) {
    const hash = await actionHash(k, t);
    assert.ok(data.actions.feedback[hash], `${k} ${t} has no feedback`);
    assert.ok(data.services.some((s) => s.brokenBy.includes(hash)) || k === "disable", `${k} ${t} breaks no service`);
  }
});

test("the case file hashes match the key, and decoys fail", needsKey, async () => {
  const q = new Map(data.caseFile.map((x) => [x.id, x]));
  const has = async (id, text) => q.get(id).answerHashes.includes(await sha256Hex(text));
  assert.ok(await has("origin", KEY.caseFile.origin));
  assert.ok(await has("account", KEY.caseFile.account));
  assert.ok(await has("mfa", KEY.caseFile.mfa));
  assert.ok(await has("ip", KEY.caseFile.ip));
  for (const p of KEY.caseFile.payload) assert.ok(await has("payload", p));
  assert.ok(await has("persistence", [...KEY.caseFile.persistence].sort().join(",")));
  for (const d of KEY.decoyAnswers.account) assert.equal(await has("account", d), false, d);
  for (const d of KEY.decoyAnswers.ip) assert.equal(await has("ip", d), false, d);
  for (const d of KEY.decoyAnswers.payload) assert.equal(await has("payload", d), false, d);
});

test("the phone call grades as the key says", needsKey, async () => {
  const vish = data.calls.vish;
  assert.equal(await sha256Hex(`${vish.id}|${KEY.call.right}`), vish.rightHash);
  for (const c of KEY.call.ok) assert.ok(vish.okHashes.includes(await sha256Hex(`${vish.id}|${c}`)), c);
  for (const c of KEY.call.wrong) assert.notEqual(await sha256Hex(`${vish.id}|${c}`), vish.rightHash);
});

/* ---------- The shell on kl-fs-01 ---------- */

function shellAt(minutes = 0) {
  return createShell({ ...data.terminal, shiftDate: data.shiftDate }, { now: () => minutes });
}

test("every terminal clue can be found at least two ways", () => {
  const ways = {
    "t-history": ["cat /home/tbell/.bash_history", "grep kcrypt ~tbell/.bash_history", "tail -n 12 /home/tbell/.bash_history"],
    "t-cron": ["cat /var/spool/cron/crontabs/tbell", "grep -r kcrypt /var/spool/cron"],
    "t-stage": ["ls -a /var/tmp", "ls /var/tmp/.kfc"],
  };
  for (const [id, commands] of Object.entries(ways)) {
    for (const command of commands) {
      const result = shellAt().run(command);
      assert.ok(matchClues(result, data.terminal.clues).includes(id), `${command} should reveal ${id}`);
    }
  }
  assert.deepEqual(matchClues(shellAt().run("ls /var/tmp"), data.terminal.clues), [], "a plain ls hides the dot folder");
});

test("the README, the attacker's SSH login, and the payload are where they should be", () => {
  const sh = shellAt();
  assert.match(sh.run("cat ~/CASE-README.txt").lines.map((l) => l.text).join("\n"), /KL-IR-2026-0050/);
  assert.match(sh.run("grep 10.40.12.140 /var/log/auth.log").lines.map((l) => l.text).join("\n"), /Accepted password for tbell/);
  assert.match(sh.run("last tbell").lines.map((l) => l.text).join("\n"), /10\.40\.12\.140/);
  assert.match(sh.run("ls -l /var/tmp/.kfc").lines.map((l) => l.text).join("\n"), /kcrypt/);
});

test("syslog shows the backup job only once its time has come", () => {
  const before = shellAt(60).run("grep kl-backup /var/log/syslog").lines.map((l) => l.text).join("\n");
  const after = shellAt(250).run("grep kl-backup /var/log/syslog").lines.map((l) => l.text).join("\n");
  assert.doesNotMatch(before, /Dec {2}1 03:00:01/);
  assert.match(after, /Dec {2}1 03:00:01/);
});

/* ---------- The SIEM ---------- */

test("every log clue matches a line that's already logged when the shift starts", () => {
  for (const clue of data.logClues) {
    const hits = logs.events.filter((e) => e.ms < shiftStart && cluesForEvent(e, [clue], logs.fields).length);
    assert.ok(hits.length > 0, `${clue.id} matches nothing before 12 AM`);
  }
});

test("the logs tell the story the case file asks for", () => {
  assert.equal(search(logs, "source=mail sdomain=harborpoint-fuel.co").rows.length, 3);
  const posts = search(logs, "source=proxy method=POST site=kestrel-sso.net").rows;
  assert.deepEqual(posts.map((e) => e.fields.user), ["tbell"]);
  const visitors = search(logs, "source=proxy site=kestrel-sso.net | count by user").rows.map((r) => r.user).sort();
  assert.deepEqual(visitors, ["dprice", "tbell"]);
  const flood = search(logs, "source=mfa user=tbell src=192.0.2.66 | count by result").rows;
  const byResult = Object.fromEntries(flood.map((r) => [r.result, r.count]));
  assert.equal(byResult.approved, 1);
  assert.ok((byResult.denied ?? 0) + (byResult.timeout ?? 0) >= 10);
  assert.equal(search(logs, "source=vpn user=tbell event=connect src=192.0.2.66").rows[0].fields.assigned, "10.40.12.140");
  assert.match(search(logs, "source=audit user=tbell op=New-InboxRule").rows[0].fields.detail, /forward-to=/);
});

test("all IPs in the data and the logs are documentation or private addresses", () => {
  const seen = new Set(JSON.stringify(data).match(/\b\d{1,3}(\.\d{1,3}){3}\b/g) ?? []);
  for (const e of logs.events) for (const ip of e.text.match(/\b\d{1,3}(\.\d{1,3}){3}\b/g) ?? []) seen.add(ip);
  for (const ip of seen) assert.ok(/^(203\.0\.113\.|198\.51\.100\.|192\.0\.2\.|10\.|127\.0\.0\.1$|0\.0\.0\.0$)/.test(ip), `real-looking IP: ${ip}`);
});

test("phone numbers are the 555-01xx range reserved for fiction", () => {
  for (const n of JSON.stringify(data).match(/\(555\) \d{3}-\d{4}/g) ?? []) assert.match(n, /\(555\) 010-01\d\d/);
});

/* ---------- Wiring ---------- */

test("the case file's first question lists every email", () => {
  const origin = data.caseFile.find((q) => q.id === "origin");
  assert.deepEqual(origin.options.map((o) => o.id), data.emails.map((m) => m.id));
  for (const q of data.caseFile) assert.equal(q.help, undefined, `${q.id} has a tip; Night 5 has no hints`);
});

test("waves and emails arrive inside the shift, and the call has a callback", () => {
  for (const w of data.waves.filter((x) => !x.conditional)) assert.ok(w.at > 0 && w.at < 360, w.id);
  for (const m of data.emails) assert.ok(m.at >= 0 && m.at < 360, m.id);
  assert.ok(data.calls[data.calls.vish.outcomes.callback.then]);
  for (const id of ["internet", "fw", "vpn", "fs", "mx", "mbx", "bkp", "idp", "staff"]) assert.ok(data.net.nodes.some((n) => n.id === id), id);
  for (const w of data.waves) for (const n of w.route) assert.ok(data.net.nodes.some((x) => x.id === n), `${w.id}: ${n}`);
});
