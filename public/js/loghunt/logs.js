/**
 * Night 3's SIEM: the weekend's network logs and the search language.
 *
 * Pure data, no DOM: the same code runs in the browser and in `node --test`.
 * Nothing here touches the network; every "log line" is built from
 * night3.json by seeded generators, so the logs are identical on every run.
 *
 * ---------- Log data (data.logs) ----------
 *   window:     { start: "2026-11-27T00:00:00" }   time zero for the logs
 *   sources:    { fw: { dvc, label, derive }, ... } one entry per log source
 *   generators: [spec, ...]                         see expandGenerator
 *
 * A line reads "2026-11-28 02:40:21 kl-dns-01 client=10.40.20.15 query=... type=TXT".
 * Every event is searchable by the fields in its line, plus:
 *   source  fw, proxy, or dns        dvc   the device that wrote the line
 *   date    2026-11-28               day   fri or sat
 *   time    02:40:21                 hour  2
 * and any derived fields its source lists (domain, qlen, site).
 *
 * ---------- Search language ----------
 *   field=value      equal, ignoring case; * is a wildcard (query=*.example.net)
 *   field!=value     not equal
 *   field>N  >= < <=  numbers compare as numbers (bytes_out>100000);
 *                     anything else compares as text, so time>=02:40 works
 *   word, "a phrase" the line contains it (ignoring case; * works here too)
 *   NOT term         the term must not match
 *   | count          how many events matched
 *   | count by f[,g] a table of how often each value appears, biggest first
 *   | sort [-]f      sort by a field (- for biggest first)
 *   | dedup f        keep the first event for each value of f
 *   | head N, | tail N   the first or last N rows (default 10)
 * All terms must match (AND). There's no OR: run two searches.
 *
 * Security note: queries are parsed by hand into plain objects. Wildcards
 * become regular expressions only after every other regex character has
 * been escaped, and nothing is ever evaluated.
 */

import { mulberry32 } from "../terminal/filesystem.js";

const DAY_NAMES = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";
const HEX = "0123456789abcdef";
export const STANDARD_FIELDS = ["source", "dvc", "date", "day", "time", "hour"];
const STAGES = ["count", "sort", "dedup", "head", "tail"];
const MAX_STAGES = 6;

export class QueryError extends Error {}

/* ---------- Time ---------- */

/** "2026-11-27T03:45:02" to epoch milliseconds, read as UTC so the time zone never matters. */
export function isoMs(iso) {
  const ms = Date.parse(`${iso}Z`);
  if (Number.isNaN(ms)) throw new Error(`Bad timestamp: ${iso}`);
  return ms;
}

const pad = (n, w = 2) => String(n).padStart(w, "0");

/** Epoch milliseconds to the pieces a log line and its fields need. */
export function timeParts(ms) {
  const d = new Date(Math.floor(ms / 1000) * 1000);
  const date = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  const time = `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
  return { date, time, day: DAY_NAMES[d.getUTCDay()], hour: d.getUTCHours(), stamp: `${date} ${time}` };
}

/* ---------- Generating events ---------- */

/** RFC 4648 base32 (lowercase, no padding), as DNS tunnels use it. */
export function base32(text) {
  const bytes = new TextEncoder().encode(text);
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

function randomString(random, alphabet, length) {
  let s = "";
  for (let i = 0; i < length; i++) s += alphabet[Math.floor(random() * alphabet.length)];
  return s;
}

/**
 * Fill one template value. Tokens:
 *   {int:LOW-HIGH}  a whole number (alone, the value is a number)
 *   {pick:a|b|c}    one of the choices
 *   {b32:N} {hex:N} N random base32 or hex characters
 *   {seq:W}         this generator's event counter, zero-padded to W digits
 *   {list.key}      a key from the row picked from the generator's rows.list
 *   {text:...}      the base32 of a fixed text
 */
function fillValue(template, ctx) {
  if (typeof template !== "string") return template;
  const whole = /^\{int:(-?\d+)-(-?\d+)\}$/.exec(template);
  if (whole) return randomInt(ctx.random, Number(whole[1]), Number(whole[2]));
  return template.replace(/\{([\w.]+)(?::([^}]*))?\}/g, (match, name, arg) => {
    switch (name) {
      case "int": {
        const [lo, hi] = arg.split("-").map(Number);
        return String(randomInt(ctx.random, lo, hi));
      }
      case "pick": {
        const choices = arg.split("|");
        return choices[Math.floor(ctx.random() * choices.length)];
      }
      case "b32":
        return randomString(ctx.random, BASE32, Number(arg));
      case "hex":
        return randomString(ctx.random, HEX, Number(arg));
      case "seq":
        return pad(ctx.seq, Number(arg) || 1);
      case "text":
        return base32(arg);
      default: {
        const [list, key] = name.split(".");
        const row = ctx.rows[list];
        if (!row || !key || !(key in row)) throw new Error(`Unknown template token ${match}`);
        return String(row[key]);
      }
    }
  });
}

function randomInt(random, lo, hi) {
  return lo + Math.floor(random() * (hi - lo + 1));
}

/** Event times for one generator, in epoch ms. */
function generatorTimes(spec, random) {
  if (Array.isArray(spec.at)) return spec.at.map(isoMs);
  const windows = spec.windows ?? [[spec.from, spec.to]];
  const skips = (spec.skip ?? []).map(([a, b]) => [isoMs(a), isoMs(b)]);
  const times = [];
  for (const [from, to] of windows) {
    const start = isoMs(from);
    const end = isoMs(to);
    if (Number.isFinite(spec.count)) {
      for (let i = 0; i < spec.count; i++) times.push(start + Math.floor(random() * (end - start)));
    } else if (Number.isFinite(spec.every) && spec.every > 0) {
      const jitter = spec.jitter ?? 0;
      for (let t = start, i = 0; t <= end && i < 20000; t = start + Math.round(++i * spec.every * 1000)) {
        times.push(t + (jitter ? randomInt(random, -jitter, jitter) * 1000 : 0));
      }
    } else {
      throw new Error("A generator needs at, count, or every");
    }
  }
  times.sort((a, b) => a - b);
  return skips.length ? times.filter((t) => !skips.some(([a, b]) => t >= a && t < b)) : times;
}

/**
 * Expand one generator spec into events.
 *   source:  a key of data.logs.sources
 *   at:      [ISO times]                       explicit events, or
 *   from/to (or windows: [[from, to], ...])    with count: N (random times) or every: seconds
 *   jitter:  seconds of random shift for "every"
 *   skip:    [[from, to], ...]                 leave these spans out
 *   rows:    { list: [ {...}, ... ] }          one row per list is picked per event
 *   fields:  { name: template, ... }           in the order the line prints them
 *   seed:    random seed
 */
export function expandGenerator(spec) {
  const random = mulberry32(spec.seed ?? 1);
  const times = generatorTimes(spec, random);
  return times.map((ms, i) => {
    const rows = {};
    for (const [list, choices] of Object.entries(spec.rows ?? {})) rows[list] = choices[Math.floor(random() * choices.length)];
    const ctx = { random, rows, seq: (spec.seqStart ?? 1) + i };
    const fields = {};
    for (const [name, template] of Object.entries(spec.fields)) fields[name] = fillValue(template, ctx);
    return { ms, source: spec.source, fields };
  });
}

/* ---------- Derived fields ---------- */

const DERIVE = {
  /** The registered domain: the last two labels of a host name. */
  domain: (value) => {
    const labels = String(value ?? "").toLowerCase().split(".").filter(Boolean);
    return labels.length >= 2 ? labels.slice(-2).join(".") : labels.join(".");
  },
  /** Length in characters. */
  length: (value) => String(value ?? "").length,
  /** The host name in a URL. */
  site: (value) => {
    const m = /^[a-z]+:\/\/([^/:?#]+)/i.exec(String(value ?? ""));
    return m ? m[1].toLowerCase() : "";
  },
};

/** A field value as it prints in a line: quoted when it holds a space. */
function printValue(value) {
  const s = String(value);
  return /\s/.test(s) ? `"${s.replace(/"/g, "'")}"` : s;
}

/**
 * Build every event from the night's log data, sorted by time.
 * Returns { events, fields } where fields lists every searchable field name.
 */
export function buildLogs(logs) {
  const sources = logs.sources;
  const raw = [];
  for (const spec of logs.generators) {
    if (!sources[spec.source]) throw new Error(`Unknown log source: ${spec.source}`);
    raw.push(...expandGenerator(spec));
  }
  raw.sort((a, b) => a.ms - b.ms);

  const fieldNames = new Set(STANDARD_FIELDS);
  const events = raw.map((e, id) => {
    const source = sources[e.source];
    const parts = timeParts(e.ms);
    const body = Object.entries(e.fields)
      .map(([k, v]) => `${k}=${printValue(v)}`)
      .join(" ");
    const fields = { source: e.source, dvc: source.dvc, date: parts.date, day: parts.day, time: parts.time, hour: parts.hour, ...e.fields };
    for (const [name, [kind, from]] of Object.entries(source.derive ?? {})) fields[name] = DERIVE[kind](e.fields[from]);
    for (const name of Object.keys(fields)) fieldNames.add(name);
    return { id, ms: e.ms, source: e.source, fields, text: `${parts.stamp} ${source.dvc} ${body}` };
  });
  return { events, fields: [...fieldNames] };
}

/* ---------- Parsing a search ---------- */

/** Split on spaces, keeping "quoted phrases" whole. Pipes become their own token. */
export function tokenizeQuery(text) {
  const tokens = [];
  let current = "";
  let quoted = false;
  let hasQuote = false;
  for (const ch of text) {
    if (ch === '"') {
      quoted = !quoted;
      hasQuote = true;
      current += ch;
    } else if (!quoted && (ch === " " || ch === "\t")) {
      if (current) tokens.push(current);
      current = "";
    } else if (!quoted && ch === "|") {
      if (current) tokens.push(current);
      tokens.push("|");
      current = "";
    } else {
      current += ch;
    }
  }
  if (quoted) throw new QueryError("A quote is never closed. Add the closing \".");
  if (current) tokens.push(current);
  return hasQuote || tokens.length ? tokens : [];
}

const unquote = (s) => (s.length >= 2 && s.startsWith('"') && s.endsWith('"') ? s.slice(1, -1) : s);

function escapeRegex(s) {
  return s.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
}

/** A matcher for a value with * wildcards. `whole` anchors it to the full value. */
function wildcard(value, whole) {
  const lower = value.toLowerCase();
  if (!lower.includes("*")) return whole ? (s) => s === lower : (s) => s.includes(lower);
  const body = lower.split("*").map(escapeRegex).join(".*");
  const re = new RegExp(whole ? `^${body}$` : body);
  return (s) => re.test(s);
}

const isNumber = (s) => /^-?\d+(\.\d+)?$/.test(String(s));
const COMPARE = /^([a-z_]+)(!=|>=|<=|=|>|<)(.*)$/i;

function parseTerm(token, fieldSet) {
  const m = COMPARE.exec(token);
  if (!m) {
    const word = unquote(token);
    if (!word) throw new QueryError("An empty phrase (\"\") matches everything. Leave it out.");
    const test = wildcard(word, false);
    return { kind: "word", text: word, test: (e) => test(e.text.toLowerCase()) };
  }
  const field = m[1].toLowerCase();
  const op = m[2];
  const value = unquote(m[3]);
  if (!fieldSet.has(field)) throw new QueryError(`There's no field called ${field}. Open the field guide to see them.`);
  if (value === "") throw new QueryError(`${field}${op} needs a value after it.`);
  if (op === "=" || op === "!=") {
    const test = wildcard(value, true);
    const eq = (e) => field in e.fields && test(String(e.fields[field]).toLowerCase());
    return { kind: "field", field, op, value, test: op === "=" ? eq : (e) => !eq(e) };
  }
  const numeric = isNumber(value);
  const want = numeric ? Number(value) : value.toLowerCase();
  const cmp = {
    ">": (a, b) => a > b,
    ">=": (a, b) => a >= b,
    "<": (a, b) => a < b,
    "<=": (a, b) => a <= b,
  }[op];
  return {
    kind: "field",
    field,
    op,
    value,
    test: (e) => {
      if (!(field in e.fields)) return false;
      const raw = e.fields[field];
      if (numeric) return isNumber(raw) && cmp(Number(raw), want);
      return cmp(String(raw).toLowerCase(), want);
    },
  };
}

function parseNumber(token, stage) {
  if (!/^\d+$/.test(token ?? "")) throw new QueryError(`${stage} needs a whole number, like | ${stage} 20.`);
  const n = Number(token);
  if (n < 1) throw new QueryError(`${stage} needs a number of 1 or more.`);
  return n;
}

function parseStage(tokens, fieldSet) {
  const [name, ...args] = tokens;
  const stage = (name ?? "").toLowerCase();
  const needField = (f) => {
    const field = (f ?? "").toLowerCase();
    if (!field) return null;
    if (!fieldSet.has(field) && field !== "count") throw new QueryError(`There's no field called ${field}.`);
    return field;
  };
  switch (stage) {
    case "count": {
      if (!args.length) return { stage: "count", by: [] };
      if (args[0].toLowerCase() !== "by" || args.length < 2) throw new QueryError("Use | count, or | count by field.");
      const by = args.slice(1).join(",").split(",").filter(Boolean).map((f) => {
        const field = (f ?? "").toLowerCase();
        if (!fieldSet.has(field)) throw new QueryError(`There's no field called ${field}.`);
        return field;
      });
      if (by.length > 3) throw new QueryError("| count by takes three fields at most.");
      return { stage: "count", by };
    }
    case "sort": {
      if (args.length !== 1) throw new QueryError("Use | sort field, or | sort -field for biggest first.");
      const desc = args[0].startsWith("-");
      const field = needField(args[0].replace(/^[-+]/, ""));
      if (!field) throw new QueryError("| sort needs a field name.");
      return { stage: "sort", field, desc };
    }
    case "dedup": {
      if (args.length !== 1) throw new QueryError("Use | dedup field.");
      return { stage: "dedup", field: needField(args[0]) };
    }
    case "head":
    case "tail":
      if (args.length > 1) throw new QueryError(`Use | ${stage} N.`);
      return { stage, n: args.length ? parseNumber(args[0], stage) : 10 };
    default:
      throw new QueryError(
        stage ? `Unknown command after |: ${stage}. Try ${STAGES.join(", ")}.` : "There's nothing after a |.",
      );
  }
}

/**
 * Parse a search into { terms, stages }. Throws QueryError with a message
 * the player can read when the search can't run (those searches are free).
 */
export function parseQuery(text, fields) {
  const fieldSet = new Set(fields);
  const tokens = tokenizeQuery(String(text ?? "").trim());
  if (!tokens.length) throw new QueryError("Type a search first, like source=proxy src=10.40.20.15.");
  const groups = [[]];
  for (const t of tokens) {
    if (t === "|") groups.push([]);
    else groups.at(-1).push(t);
  }
  const [filterTokens, ...stageTokens] = groups;
  if (stageTokens.length > MAX_STAGES) throw new QueryError(`Use ${MAX_STAGES} pipes at most.`);

  const terms = [];
  let negate = false;
  for (const token of filterTokens) {
    if (token === "NOT" || token === "not") {
      if (negate) throw new QueryError("NOT NOT cancels itself out. Leave both out.");
      negate = true;
      continue;
    }
    if (/^(AND|OR)$/i.test(token)) {
      if (token.toUpperCase() === "OR") throw new QueryError("OR isn't supported. Every term must match; run two searches instead.");
      continue; // AND is what spaces already mean
    }
    const term = parseTerm(token, fieldSet);
    if (negate) {
      const inner = term.test;
      term.test = (e) => !inner(e);
      term.negated = true;
      negate = false;
    }
    terms.push(term);
  }
  if (negate) throw new QueryError("NOT needs a term after it.");
  const stages = stageTokens.map((group) => parseStage(group, fieldSet));
  return { terms, stages };
}

/** True when the event matches every term of a parsed search. */
export function matchesTerms(event, terms) {
  return terms.every((t) => t.test(event));
}

/* ---------- Running a search ---------- */

function compareValues(a, b) {
  if (isNumber(a) && isNumber(b)) return Number(a) - Number(b);
  const x = String(a ?? "");
  const y = String(b ?? "");
  return x < y ? -1 : x > y ? 1 : 0;
}

/**
 * Run a parsed search over the events.
 * Returns
 *   { kind: "events", rows: [event], matched } or
 *   { kind: "table", columns: [names], rows: [{...}], matched }
 * `matched` counts events that passed the filter, before any pipes.
 */
export function runQuery(events, parsed) {
  let rows = parsed.terms.length ? events.filter((e) => matchesTerms(e, parsed.terms)) : events.slice();
  const matched = rows.length;
  let kind = "events";
  let columns = null;
  const get = (row, field) => (kind === "events" ? row.fields[field] : row[field]);

  for (const stage of parsed.stages) {
    switch (stage.stage) {
      case "count": {
        if (!stage.by.length) {
          rows = [{ count: rows.length }];
          columns = ["count"];
        } else {
          const counts = new Map();
          for (const row of rows) {
            const values = stage.by.map((f) => get(row, f));
            if (values.some((v) => v === undefined)) continue;
            const key = JSON.stringify(values);
            const entry = counts.get(key) ?? { values, count: 0 };
            entry.count += 1;
            counts.set(key, entry);
          }
          rows = [...counts.values()]
            .sort((a, b) => b.count - a.count || compareValues(a.values[0], b.values[0]))
            .map(({ values, count }) => Object.fromEntries([...stage.by.map((f, i) => [f, values[i]]), ["count", count]]));
          columns = [...stage.by, "count"];
        }
        kind = "table";
        break;
      }
      case "sort": {
        const dir = stage.desc ? -1 : 1;
        rows = rows
          .map((row, i) => ({ row, i }))
          .sort((a, b) => {
            const av = get(a.row, stage.field);
            const bv = get(b.row, stage.field);
            if (av === undefined && bv === undefined) return a.i - b.i;
            if (av === undefined) return 1; // missing values always last
            if (bv === undefined) return -1;
            return dir * compareValues(av, bv) || a.i - b.i;
          })
          .map(({ row }) => row);
        break;
      }
      case "dedup": {
        const seen = new Set();
        rows = rows.filter((row) => {
          const v = get(row, stage.field);
          if (v === undefined) return true;
          const key = String(v).toLowerCase();
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });
        break;
      }
      case "head":
        rows = rows.slice(0, stage.n);
        break;
      case "tail":
        rows = rows.slice(-stage.n);
        break;
      default:
        break;
    }
  }
  return kind === "events" ? { kind, rows, matched } : { kind, columns, rows, matched };
}

/** Parse and run in one step. Throws QueryError for a search that can't run. */
export function search(logs, text) {
  return runQuery(logs.events, parseQuery(text, logs.fields));
}

/**
 * Which clues does this event satisfy? Each clue has `match`: a search
 * (filter terms only, no pipes), or a list of searches where any one will do.
 */
export function cluesForEvent(event, clues, fields) {
  return clues.filter((clue) => compileClue(clue, fields).some((terms) => matchesTerms(event, terms))).map((c) => c.id);
}

const clueCache = new WeakMap();
function compileClue(clue, fields) {
  if (!clueCache.has(clue)) {
    const searches = Array.isArray(clue.match) ? clue.match : [clue.match];
    clueCache.set(
      clue,
      searches.map((text) => {
        const parsed = parseQuery(text, fields);
        if (parsed.stages.length) throw new Error(`Clue ${clue.id}: a clue match can't use pipes`);
        return parsed.terms;
      }),
    );
  }
  return clueCache.get(clue);
}
