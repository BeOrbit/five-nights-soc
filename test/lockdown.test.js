/**
 * Night 4 checks: the rules engine, and that the night's data is a fair
 * puzzle (the starting setup fails, a careful setup passes everything, and
 * every trap does what its explanation says).
 *
 * The plaintext key (request verdicts, the call, the runbook order) lives in
 * test/answer-key-night4.local.json, which is gitignored. Key checks skip
 * when it isn't there.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { sha256Hex } from "../public/js/answers.js";
import {
  inRange,
  evaluateFirewall,
  evaluateDns,
  dnsLogging,
  hostState,
  gradeRunbook,
  runAttempt,
  checkFirewallFlows,
  checkDnsLookups,
  nameUnder,
  ruleText,
  HOST_START,
} from "../public/js/lockdown/policy.js";
import { loadNight } from "./helpers.js";

const data = loadNight(4);
const fwById = new Map(data.firewall.cards.map((c) => [c.id, c]));
const dnsById = new Map(data.dns.cards.map((c) => [c.id, c]));
const stepById = new Map(data.runbook.map((s) => [s.id, s]));
const rules = (ids) => ids.map((id) => fwById.get(id));
const dnsCards = (ids) => ids.map((id) => dnsById.get(id));
const steps = (ids) => ids.map((id) => stepById.get(id));

const KEY_FILE = new URL("./answer-key-night4.local.json", import.meta.url);
const KEY = existsSync(KEY_FILE) ? JSON.parse(readFileSync(KEY_FILE, "utf8")) : null;
const needsKey = KEY ? {} : { skip: "no test/answer-key-night4.local.json (the plaintext key is kept out of git)" };

// A careful setup, written out here so the puzzle is checked end to end.
const GOOD_FW = ["web-in", "vpn-ssh", "srv-dns", "srv-proxy", "srv-backup", "srv-deny", "ns1-out", "px-out"];
const GOOD_DNS = ["log", "sinkhole", "srv-allow", "fwd-all"];
const GOOD_RUNBOOK = ["rb-isolate", "rb-image", "rb-remove", "rb-rebuild", "rb-mfa"];

/* ---------- Engine ---------- */

test("address ranges", () => {
  assert.ok(inRange("10.40.20.15", "10.40.20.0/24"));
  assert.ok(!inRange("10.40.21.15", "10.40.20.0/24"));
  assert.ok(inRange("198.51.100.61", "any"));
  assert.ok(inRange("198.51.100.61", "198.51.100.61"));
  assert.ok(!inRange("198.51.100.62", "198.51.100.61"));
  assert.ok(inRange("1.2.3.4", "0.0.0.0/0"));
  assert.ok(!inRange("nonsense", "10.0.0.0/8"));
  assert.ok(!inRange("10.0.0.1", "10.0.0.0/33"));
});

test("the firewall is first match, with an implicit deny", () => {
  const allowAll = { id: "a", action: "allow", src: "any", dst: "any", proto: "any", port: "any" };
  const denySsh = { id: "d", action: "deny", src: "any", dst: "any", proto: "tcp", port: 22 };
  const ssh = { src: "1.1.1.1", dst: "10.0.0.1", proto: "tcp", port: 22 };
  assert.deepEqual(evaluateFirewall([allowAll, denySsh], ssh), { action: "allow", rule: "a", implicit: false });
  assert.deepEqual(evaluateFirewall([denySsh, allowAll], ssh), { action: "deny", rule: "d", implicit: false });
  assert.deepEqual(evaluateFirewall([], ssh), { action: "deny", rule: null, implicit: true });
  assert.equal(evaluateFirewall([denySsh], { ...ssh, proto: "udp" }).implicit, true);
  assert.equal(ruleText(fwById.get("vpn-ssh")), "ALLOW 10.40.12.0/24 → 10.40.20.0/24 tcp/22");
});

test("DNS: internal names, type blocks, sinkholes, allowlists, then forwarding", () => {
  const q = (name, client = "10.40.20.15", qtype = "A") => ({ name, client, qtype });
  assert.ok(nameUnder("a.x.kstrl-cdn.net", "kstrl-cdn.net"));
  assert.ok(nameUnder("kstrl-cdn.net", "*.kstrl-cdn.net"));
  assert.ok(!nameUnder("notkstrl-cdn.net", "kstrl-cdn.net"));
  assert.equal(evaluateDns([], q("kl-bkp-01.kestrel.internal")).answer, "resolved");
  assert.equal(evaluateDns([], q("example.com")).answer, "refused");
  assert.equal(evaluateDns(dnsCards(["fwd-all"]), q("example.com")).answer, "resolved");
  assert.equal(evaluateDns(dnsCards(["fwd-all", "sinkhole"]), q("1.x.kstrl-cdn.net")).answer, "sinkholed");
  assert.equal(evaluateDns(dnsCards(["fwd-all", "srv-allow"]), q("relay.kstrl-sync.net")).answer, "refused");
  assert.equal(evaluateDns(dnsCards(["fwd-all", "srv-allow"]), q("relay.kstrl-sync.net"), { extraAllowed: ["kstrl-sync.net"] }).answer, "resolved");
  assert.equal(evaluateDns(dnsCards(["fwd-all", "srv-allow"]), q("www.partner-freight.example", "10.40.12.45")).answer, "resolved");
  assert.equal(evaluateDns(dnsCards(["fwd-all", "block-txt"]), q("_dmarc.partner-freight.example", "10.40.0.25", "TXT")).answer, "refused");
  assert.ok(dnsLogging(dnsCards(["log"])));
  assert.ok(!dnsLogging(dnsCards(["log", "nolog"])));
  assert.ok(!dnsLogging([]));
});

test("the runbook replays in order, and evidence only counts if it's captured first", () => {
  assert.deepEqual(hostState([]), { ...HOST_START });
  const good = hostState(steps(GOOD_RUNBOOK));
  assert.equal(good.isolated, true);
  assert.equal(good.implant, false);
  assert.equal(good.evidence, true);
  assert.equal(good.evidenceLost, false);
  assert.equal(good.mfa, true);
  const offFirst = hostState(steps(["rb-off", "rb-image"]));
  assert.equal(offFirst.evidence, false);
  assert.equal(offFirst.evidenceLost, true);
  const cleanFirst = hostState(steps(["rb-remove", "rb-image"]));
  assert.equal(cleanFirst.evidenceLost, true);
  const reinfected = hostState(steps(["rb-isolate", "rb-image", "rb-remove", "rb-restore"]));
  assert.equal(reinfected.implant, true);
});

test("runbook grading", () => {
  const xp = data.config.xp;
  assert.equal(gradeRunbook(GOOD_RUNBOOK, GOOD_RUNBOOK, xp).xp, xp.runbookPerfect);
  assert.equal(gradeRunbook([], GOOD_RUNBOOK, xp).xp, 0);
  const swapped = gradeRunbook(["rb-image", "rb-isolate", "rb-remove", "rb-rebuild", "rb-mfa"], GOOD_RUNBOOK, xp);
  assert.equal(swapped.inPlace, 3);
  assert.equal(swapped.xp, 3 * xp.runbookStepInPlace);
  const decoy = gradeRunbook(["rb-isolate", "rb-wipe"], GOOD_RUNBOOK, xp);
  assert.equal(decoy.decoys, 1);
  assert.equal(decoy.xp, xp.runbookStepInPlace + xp.runbookDecoy);
});

/* ---------- The puzzle ---------- */

function world({ fw = data.firewall.start, dns = data.dns.start, ran = [], extraAllowed = [] } = {}) {
  return { rules: rules(fw), dnsCards: dnsCards(dns), extraAllowed, host: hostState(steps(ran)) };
}

/** Runbook steps finished by a given minute, if started the moment it opens. */
function finishedBy(minute, order = GOOD_RUNBOOK) {
  const { runbookOpensAt, runbookStepMinutes } = data.config;
  return order.filter((_, i) => runbookOpensAt + (i + 1) * runbookStepMinutes <= minute);
}

test("the starting setup lets every attempt through", () => {
  for (const attempt of data.attempts) {
    assert.equal(runAttempt(attempt, world()).spread, true, attempt.id);
  }
});

test("a careful setup stops every attempt on time and keeps the business running", () => {
  for (const attempt of data.attempts) {
    const result = runAttempt(attempt, world({ fw: GOOD_FW, dns: GOOD_DNS, ran: finishedBy(attempt.at) }));
    assert.equal(result.spread, false, `${attempt.id}: ${JSON.stringify(result.paths)}`);
  }
  for (const row of checkFirewallFlows(rules(GOOD_FW), data.firewall.flows)) assert.ok(row.ok, row.id);
  for (const row of checkDnsLookups(dnsCards(GOOD_DNS), data.dns.lookups)) assert.ok(row.ok, row.id);
  assert.ok(dnsLogging(dnsCards(GOOD_DNS)));
});

test("the starting setup fails the threat tests and passes the business ones", () => {
  const fw = checkFirewallFlows(rules(data.firewall.start), data.firewall.flows);
  for (const row of fw) assert.equal(row.ok, row.kind === "business", row.id);
  const dns = checkDnsLookups(dnsCards(data.dns.start), data.dns.lookups);
  for (const row of dns) assert.equal(row.ok, row.kind === "business", row.id);
});

test("rule order matters: a deny under a broad allow does nothing", () => {
  const backwards = ["web-in", "srv-out-any", "srv-deny", "vpn-ssh", "ns1-out", "px-out"];
  const beacon = data.attempts.find((a) => a.id === "a-beacon");
  assert.equal(runAttempt(beacon, world({ fw: backwards })).spread, true);
  const denyFirst = ["web-in", "srv-deny", "srv-dns", "srv-proxy", "srv-backup", "vpn-ssh", "ns1-out", "px-out"];
  const flows = checkFirewallFlows(rules(denyFirst), data.firewall.flows);
  assert.equal(flows.find((f) => f.id === "b-dns").ok, false, "srv-deny above srv-dns breaks lookups");
});

test("each trap reopens the hole its explanation names", () => {
  const vish = fwById.get("fuel-callback");
  const beacon = data.attempts.find((a) => a.id === "a-beacon");
  assert.equal(runAttempt(beacon, world({ fw: ["fuel-callback", ...GOOD_FW] })).spread, true);
  assert.equal(vish.injected, true);

  const tunnel = data.attempts.find((a) => a.id === "a-dns");
  assert.equal(runAttempt(tunnel, world({ fw: GOOD_FW, dns: GOOD_DNS, extraAllowed: ["kstrl-sync.net"] })).spread, true);
  assert.equal(runAttempt(tunnel, world({ fw: GOOD_FW, dns: ["log", "sinkhole", "fwd-all"] })).spread, true, "a sinkhole alone misses the new domain");

  const hole = data.attempts.find((a) => a.id === "a-jordan-hole");
  assert.equal(hole.conditional, true);
  assert.equal(data.requests.find((r) => r.id === "cr-jordan").onApprove.triggers, "a-jordan-hole");
  assert.equal(runAttempt(hole, world({ fw: GOOD_FW, dns: GOOD_DNS })).spread, false, "no hole without the bad approval");
  assert.equal(runAttempt(hole, world({ fw: ["jordan-home", ...GOOD_FW], dns: GOOD_DNS })).spread, true);
  assert.equal(runAttempt(hole, world({ fw: ["block-61-in", "block-61-out", "jordan-home", ...GOOD_FW], dns: GOOD_DNS })).spread, false);

  const login = data.attempts.find((a) => a.id === "a-login");
  assert.equal(runAttempt(login, world({ fw: GOOD_FW, dns: GOOD_DNS, ran: finishedBy(login.at, ["rb-isolate", "rb-image", "rb-remove", "rb-rebuild"]) })).spread, true, "no MFA, no stop");
  assert.equal(runAttempt(login, world({ fw: GOOD_FW, dns: GOOD_DNS, ran: finishedBy(login.at) })).spread, false);

  const lateral = data.attempts.find((a) => a.id === "a-lateral");
  assert.equal(runAttempt(lateral, world({ fw: GOOD_FW, dns: GOOD_DNS })).spread, true, "the firewall can't stop same-network traffic");
});

test("the containment step finishes before the lateral move when run on time", () => {
  const lateral = data.attempts.find((a) => a.id === "a-lateral");
  assert.ok(finishedBy(lateral.at).includes("rb-isolate"));
  const tunnel = data.attempts.find((a) => a.id === "a-dns");
  assert.ok(!finishedBy(tunnel.at).includes("rb-isolate"), "the DNS tunnel lands before containment, so ns1 has to stop it");
  const login = data.attempts.find((a) => a.id === "a-login");
  assert.ok(finishedBy(login.at).includes("rb-mfa"));
});

/* ---------- Data hygiene ---------- */

test("night4.json holds hashes, not plaintext verdicts or the runbook order", () => {
  for (const r of data.requests) {
    assert.match(r.verdictHash, /^[0-9a-f]{64}$/, r.id);
    assert.equal(Object.hasOwn(r, "verdict"), false, r.id);
  }
  for (const s of data.runbook) {
    assert.match(s.slotHash, /^[0-9a-f]{64}$/, s.id);
    assert.equal(Object.hasOwn(s, "order"), false, s.id);
  }
  assert.match(data.calls.vish.rightHash, /^[0-9a-f]{64}$/);
});

test("the key matches the hashes", needsKey, async () => {
  for (const r of data.requests) {
    assert.equal(await sha256Hex(`${r.id}|${KEY.requests[r.id]}`), r.verdictHash, r.id);
  }
  assert.equal(await sha256Hex(`n4-vish|${KEY.call.right}`), data.calls.vish.rightHash);
  for (const s of data.runbook) {
    const pos = KEY.runbook.indexOf(s.id);
    assert.equal(await sha256Hex(`runbook|${s.id}|${pos + 1}`), pos >= 0 ? s.slotHash : await sha256Hex(`runbook|${s.id}|0`), s.id);
  }
  assert.deepEqual(KEY.runbook, GOOD_RUNBOOK);
});

test("every address is private or from a documentation range", () => {
  const text = JSON.stringify(data);
  const ips = text.match(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g);
  for (const ip of new Set(ips)) {
    const ok = inRange(ip, "10.0.0.0/8") || inRange(ip, "192.0.2.0/24") || inRange(ip, "198.51.100.0/24") || inRange(ip, "203.0.113.0/24") || ip === "0.0.0.0";
    assert.ok(ok, ip);
  }
});

test("requests, calls, and attempts are wired to things that exist", () => {
  const minutes = (data.config.shiftEndHour - data.config.shiftStartHour) * 60;
  for (const r of data.requests) {
    assert.ok(r.at > 0 && r.at < minutes, r.id);
    for (const id of r.onApprove?.fwInsert ?? []) assert.ok(fwById.get(id)?.injected, id);
  }
  for (const a of data.attempts) {
    if (a.conditional) assert.ok(a.delay > 0 && data.requests.some((r) => r.onApprove?.triggers === a.id), a.id);
    else assert.ok(a.at > 0 && a.at < minutes, a.id);
    for (const p of a.paths) for (const n of p.route) assert.ok(data.net.nodes.some((x) => x.id === n), n);
  }
  for (const id of [...data.firewall.start]) assert.ok(fwById.has(id), id);
  for (const id of [...data.dns.start]) assert.ok(dnsById.has(id), id);
  const vish = data.calls.vish;
  for (const c of vish.choices) assert.ok(vish.outcomes[c.id], c.id);
  assert.ok(data.calls[vish.outcomes.callback.then]);
});

test("max XP is 1000", () => {
  const { xp } = data.config;
  const max = data.attempts.filter((a) => !a.conditional).length * xp.attemptBlocked + data.requests.length * xp.requestRight + xp.callRight + xp.runbookPerfect + xp.servicesAllUp;
  assert.equal(max, 1000);
});

test("every call line is short enough to speak in one go", () => {
  const calls = [...Object.values(data.calls), ...Object.values(JSON.parse(readFileSync(new URL("../public/data/calls.json", import.meta.url), "utf8")).calls)];
  for (const call of calls) {
    const lines = [...call.lines, ...Object.values(call.outcomes ?? {}).flatMap((o) => o.lines)];
    for (const line of lines) {
      assert.ok(line.text.length <= 260, `${call.id}: ${line.text.slice(0, 40)}`);
      assert.ok(!/[—–]/.test(line.text), `${call.id}: no dashes in spoken lines`);
    }
  }
});
