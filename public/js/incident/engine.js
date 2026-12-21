/**
 * Night 5's rules: response actions, the attacker's moves, strikes, and
 * what's broken at 6 AM. Pure, no DOM, so the same code runs in the
 * browser and under `node --test`.
 *
 * Response actions are named by a key such as "n5|disable|tbell". The
 * night data never says in plain text which actions are right: it holds
 * SHA-256 hashes of the keys (data.actions.right, ok, unneeded, wrong),
 * and each wave lists the hashes of the actions that stop it. As with the
 * case files, this keeps the answers out of plain sight; it isn't
 * anti-cheat.
 *
 * Action kinds and their targets:
 *   disable    an account id      (tbell)
 *   kill       an account id      end its VPN sessions
 *   rules      an account id      remove its mailbox rules
 *   isolate    a host name        (kl-fs-01)
 *   quarantine a path on the quarantine host (/var/tmp/x)
 *   block      a domain           at the mail gateway and the proxy
 *   purge      an email id        from every mailbox
 */

import { sha256Hex, normalizePathAnswer } from "../answers.js";
import { evaluateFirewall, checkFirewallFlows } from "../lockdown/policy.js";

export const ACTION_KINDS = ["disable", "kill", "rules", "isolate", "quarantine", "block", "purge"];
const TARGET = /^[a-z0-9._@\/-]{1,120}$/;

/** The key for an action, normalized, or null if it can't be one. */
export function actionKey(kind, target) {
  if (!ACTION_KINDS.includes(kind)) return null;
  let t = String(target ?? "").trim().toLowerCase();
  if (kind === "quarantine") t = normalizePathAnswer(t);
  if (kind === "block") t = t.replace(/^\*\./, "").replace(/\.$/, "");
  if (!t || !TARGET.test(t)) return null;
  return `n5|${kind}|${t}`;
}

export async function actionHash(kind, target) {
  const key = actionKey(kind, target);
  return key ? sha256Hex(key) : null;
}

/** right, ok, unneeded, wrong, or none (no effect worth grading). */
export function gradeAction(hash, actions) {
  if (actions.right.includes(hash)) return "right";
  if (actions.wrong.includes(hash)) return "wrong";
  if (actions.unneeded.includes(hash)) return "unneeded";
  if (actions.ok.includes(hash)) return "ok";
  return "none";
}

/** Has the player already earned the XP for this right action (or another way of doing the same step)? */
export function rightGroupFor(hash, actions) {
  const i = actions.rightGroups.findIndex((g) => g.includes(hash));
  return i < 0 ? null : i;
}

/**
 * Does a wave get through? `world` is { done: Set of action hashes, rules: live firewall cards }.
 * Returns { blocked, by: "action" | "firewall" | null, stopAt, why }.
 */
export function waveOutcome(wave, world) {
  if (wave.fwFlow) {
    const verdict = evaluateFirewall(world.rules, wave.fwFlow);
    if (verdict.action === "deny") {
      return { blocked: true, by: "firewall", stopAt: "fw", why: verdict.implicit ? "no firewall rule let it in" : `firewall rule ${verdict.rule} dropped it` };
    }
  }
  if (wave.blockedBy.some((hash) => world.done.has(hash))) {
    return { blocked: true, by: "action", stopAt: wave.stopAt, why: "one of your response actions was already in place" };
  }
  return { blocked: false, by: null, stopAt: null, why: "nothing you had in place stood in its way" };
}

/** Business firewall flows that the live rules break. */
export function brokenFlows(rules, flows) {
  return checkFirewallFlows(rules, flows).filter((r) => r.kind === "business" && !r.ok);
}

/** Every business thing broken right now: firewall flows plus services an action knocked out. */
export function brokenServices({ rules, flows, services, done }) {
  const fw = brokenFlows(rules, flows).map((r) => ({ id: r.id, label: r.label, owner: r.owner, complaint: r.complaint }));
  const other = services.filter((s) => s.brokenBy.some((hash) => done.has(hash))).map(({ id, label, owner, complaint }) => ({ id, label, owner, complaint }));
  return [...fw, ...other];
}

/** Does the live firewall block the attacker at the VPN without breaking business? (the firewall's right action) */
export function firewallContains(rules, flows) {
  const rows = checkFirewallFlows(rules, flows);
  return rows.every((r) => r.ok);
}

/** Best possible XP for the night, from its config and data. */
export function maxPossibleXp(data) {
  const { xp } = data.config;
  return (
    data.emails.length * xp.emailRight +
    data.waves.filter((w) => !w.conditional).length * xp.waveBlocked +
    xp.callRight +
    (data.actions.rightGroups.length + 1) * xp.actionRight + // +1: the firewall block
    data.caseFile.length * xp.correctAnswer +
    (data.terminal.clues.length + data.logClues.length) * xp.clueFound +
    xp.survived +
    xp.servicesAllUp
  );
}

/** Is the night lost? */
export function breached(strikes, maxStrikes) {
  return strikes >= maxStrikes;
}
