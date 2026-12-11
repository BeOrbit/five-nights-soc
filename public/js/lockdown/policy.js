/**
 * Night 4's rules engine: the firewall, the DNS resolver, the cleanup
 * runbook, and the attacker's attempts. Pure functions with no DOM, so the
 * whole night can be checked in Node (test/lockdown.test.js).
 *
 *   Firewall   rules are checked top to bottom; the first rule that matches
 *              a connection decides it. A connection that matches nothing is
 *              dropped (the implicit deny at the bottom of every policy).
 *   DNS (ns1)  internal names always answer. Then a blocked record type, a
 *              sinkholed domain, a network's allowlist, and last the
 *              forwarding cards decide whether an internet name resolves.
 *   Runbook    the cleanup steps for kl-rpt-01, run in the order the player
 *              put them. hostState() replays the finished steps.
 *   Attempts   each of the attacker's tries is a list of paths. If any path
 *              works against what's deployed when it fires, the attack spreads.
 */

/* ---------- Addresses ---------- */

export function ipToInt(ip) {
  const parts = String(ip).split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const v = Number(part);
    if (v > 255) return null;
    n = n * 256 + v;
  }
  return n;
}

/** True if `ip` is inside `range`: "any", a single address, or CIDR ("10.40.20.0/24"). */
export function inRange(ip, range) {
  if (range === "any") return true;
  const [base, bitsText] = String(range).split("/");
  const bits = bitsText === undefined ? 32 : Number(bitsText);
  const a = ipToInt(ip);
  const b = ipToInt(base);
  if (a === null || b === null || !(bits >= 0 && bits <= 32)) return false;
  if (bits === 0) return true;
  const size = 2 ** (32 - bits);
  return Math.floor(a / size) === Math.floor(b / size);
}

/** A range given as one string or a list of strings. */
function inAny(ip, ranges) {
  return (Array.isArray(ranges) ? ranges : [ranges]).some((r) => inRange(ip, r));
}

/* ---------- Firewall ---------- */

export function ruleMatches(rule, flow) {
  return (
    inAny(flow.src, rule.src) &&
    inAny(flow.dst, rule.dst) &&
    (rule.proto === "any" || rule.proto === flow.proto) &&
    (rule.port === "any" || Number(rule.port) === Number(flow.port))
  );
}

/**
 * Decide one connection. `rules` is the policy in order (rule objects).
 * Returns { action: "allow" | "deny", rule: id or null, implicit }.
 */
export function evaluateFirewall(rules, flow) {
  for (const rule of rules) {
    if (ruleMatches(rule, flow)) return { action: rule.action, rule: rule.id, implicit: false };
  }
  return { action: "deny", rule: null, implicit: true };
}

/** A rule as one line of text: "ALLOW 10.40.12.0/24 → 10.40.20.0/24 tcp/22". */
export function ruleText(rule) {
  const list = (r) => (Array.isArray(r) ? r.join(", ") : r);
  const port = rule.proto === "any" ? "any" : `${rule.proto}/${rule.port}`;
  return `${rule.action.toUpperCase()} ${list(rule.src)} → ${list(rule.dst)} ${port}`;
}

/* ---------- DNS (ns1) ---------- */

/** True if `name` is `domain` or a name under it. "*." in front means the same. */
export function nameUnder(name, domain) {
  const n = String(name).toLowerCase().replace(/\.$/, "");
  const d = String(domain).toLowerCase().replace(/^\*\./, "").replace(/\.$/, "");
  return n === d || n.endsWith(`.${d}`);
}

/**
 * Decide one lookup against the enforced DNS cards.
 * `cards` are card objects with an `effect`; `extraAllowed` lists names that
 * approved change requests added to every allowlist.
 * Returns { answer: "resolved" | "sinkholed" | "refused", by: card id or reason }.
 */
export function evaluateDns(cards, query, { internalZone = "kestrel.internal", extraAllowed = [] } = {}) {
  const effects = cards.map((c) => ({ id: c.id, ...c.effect }));
  if (nameUnder(query.name, internalZone)) return { answer: "resolved", by: "internal" };

  const typeBlock = effects.find((e) => e.type === "blockType" && e.qtype === query.qtype);
  if (typeBlock) return { answer: "refused", by: typeBlock.id };

  const hole = effects.find((e) => e.type === "sinkhole" && nameUnder(query.name, e.domain));
  if (hole) return { answer: "sinkholed", by: hole.id };

  const list = effects.find((e) => e.type === "allowlist" && inAny(query.client, e.clients));
  if (list) {
    const allowed = [...list.allowed, ...extraAllowed].some((d) => nameUnder(query.name, d));
    return allowed ? { answer: "resolved", by: list.id } : { answer: "refused", by: list.id };
  }

  const fwd = effects.find((e) => e.type === "forward" && inAny(query.client, e.clients));
  if (fwd) return { answer: "resolved", by: fwd.id };
  return { answer: "refused", by: "no-forwarding" };
}

/** Does any enforced card turn query logging on (and none turn it off)? */
export function dnsLogging(cards) {
  const types = cards.map((c) => c.effect.type);
  return types.includes("log") && !types.includes("nolog");
}

/* ---------- Runbook for kl-rpt-01 ---------- */

/** What the host looks like before any cleanup step runs. */
export const HOST_START = Object.freeze({
  powered: true,
  isolated: false,
  implant: true,
  mfa: false,
  evidence: false, // an image was captured while the evidence was still there
  evidenceLost: false, // something destroyed evidence before an image was taken
  logsWiped: false,
});

/**
 * Replay finished steps (step objects with an `effect`) in order and return
 * the host's state. Order matters: an image taken after a power-off or a log
 * wipe doesn't count as preserved evidence.
 */
export function hostState(steps) {
  const s = { ...HOST_START };
  for (const step of steps) {
    const e = step.effect ?? {};
    if (e.isolate) s.isolated = true;
    if (e.image) {
      if (s.powered && !s.evidenceLost) s.evidence = true;
    }
    if (e.powerOff) {
      if (!s.evidence) s.evidenceLost = true;
      s.powered = false;
    }
    if (e.wipeLogs) {
      if (!s.evidence) s.evidenceLost = true;
      s.logsWiped = true;
    }
    if (e.removeImplant) {
      if (!s.evidence) s.evidenceLost = true;
      s.implant = false;
    }
    if (e.rebuild) {
      if (!s.evidence) s.evidenceLost = true;
      s.implant = false;
      s.powered = true;
    }
    if (e.restoreInfected) {
      s.implant = true;
      s.powered = true;
    }
    if (e.mfa) s.mfa = true;
  }
  return s;
}

/**
 * Score the runbook the player ran: `ran` is the list of step ids in their
 * order, `right` the correct order (resolved from the hashes at load time).
 * Any step not in `right` is a decoy. Returns { xp, inPlace, decoys, perfect }.
 */
export function gradeRunbook(ran, right, xp) {
  let inPlace = 0;
  let decoys = 0;
  ran.forEach((id, i) => {
    if (!right.includes(id)) decoys += 1;
    else if (right[i] === id) inPlace += 1;
  });
  const perfect = ran.length === right.length && ran.every((id, i) => id === right[i]);
  const total = (perfect ? xp.runbookPerfect : inPlace * xp.runbookStepInPlace) + decoys * xp.runbookDecoy;
  return { xp: total, inPlace, decoys, perfect };
}

/* ---------- The attacker's attempts ---------- */

/**
 * Does one path of an attempt work? `world` holds what's deployed:
 *   { rules, dnsCards, extraAllowed, host, net } where net maps names to IPs.
 * Returns { works, why } with a short reason either way.
 */
export function pathWorks(path, world) {
  const { host } = world;
  const fromHost = path.fromHost === true;
  if (fromHost) {
    if (!host.powered) return { works: false, why: "kl-rpt-01 was powered off" };
    if (!host.implant) return { works: false, why: "the implant was already removed from kl-rpt-01" };
    if (host.isolated) return { works: false, why: "kl-rpt-01 was in the quarantine network" };
  }
  switch (path.type) {
    case "fw": {
      if (!fromHost && path.toHost && host.isolated) return { works: false, why: "kl-rpt-01 was in the quarantine network" };
      if (!fromHost && path.toHost && !host.powered) return { works: false, why: "kl-rpt-01 was powered off" };
      const verdict = evaluateFirewall(world.rules, path.flow);
      if (verdict.action === "allow") return { works: true, why: `the firewall allowed it (rule ${verdict.rule})` };
      return { works: false, why: verdict.implicit ? "no firewall rule allowed it (implicit deny)" : `firewall rule ${verdict.rule} blocked it` };
    }
    case "dns": {
      const r = evaluateDns(world.dnsCards, path.query, { extraAllowed: world.extraAllowed });
      if (r.answer === "resolved") return { works: true, why: r.by === "internal" ? "ns1 answered it" : `ns1 resolved it (${r.by})` };
      return { works: false, why: r.answer === "sinkholed" ? `ns1 sinkholed it (${r.by})` : `ns1 refused it (${r.by})` };
    }
    case "lateral":
      return { works: true, why: "nothing stood between kl-rpt-01 and the file server on the server network" };
    case "login":
      return host.mfa ? { works: false, why: "the login needed a second factor the attacker didn't have" } : { works: true, why: "the stolen password was all it took" };
    default:
      return { works: false, why: "unknown path" };
  }
}

/** Run one attempt. It spreads if any path works. Returns { spread, paths: [{ label, works, why }] }. */
export function runAttempt(attempt, world) {
  const paths = attempt.paths.map((p) => ({ label: p.label, ...pathWorks(p, world) }));
  return { spread: paths.some((p) => p.works), paths };
}

/** Check a list of flows (firewall) or lookups (dns) against a config. Each row gets ok = result matched expect. */
export function checkFirewallFlows(rules, flows) {
  return flows.map((f) => {
    const v = evaluateFirewall(rules, f);
    return { ...f, result: v.action, rule: v.rule, implicit: v.implicit, ok: v.action === f.expect };
  });
}

export function checkDnsLookups(cards, lookups, extraAllowed = []) {
  return lookups.map((q) => {
    const r = evaluateDns(cards, q, { extraAllowed });
    const result = r.answer === "resolved" ? "resolve" : "block";
    return { ...q, result, answer: r.answer, by: r.by, ok: result === q.expect };
  });
}
