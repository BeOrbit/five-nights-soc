# five-nights-soc
A survival-style cybersecurity training game: work five SOC night shifts with hands-on phishing, terminal, log hunt, and incident response labs. Built for Security+ practice.

## Run locally

```sh
npm install
npm run dev      # http://localhost:8787
npm test         # unit tests
```

## Deploy

```sh
npx wrangler login   # first time only
npm run deploy       # https://five-nights-soc.beorbit.workers.dev
```

## Project layout

| Path | What it is |
| --- | --- |
| `wrangler.jsonc` | Cloudflare Workers config: Worker name, entry point, static assets folder |
| `src/index.js` | The Worker: serves `public/` and adds security headers to every response |
| `public/index.html` | Page layout: the monitor, logon, desktop menu, How to Play memo, and each night's screens |
| `public/css/style.css` | All styles (2000s workstation theme, flag states, tooltip, mobile layout) |
| `public/js/app.js` | Entry point: main menu, shift roster and unlocks, memo, credits, log off, settings |
| `public/js/screens.js` | Screen switching and the taskbar |
| `public/js/ui.js`, `public/js/ranks.js` | Shared DOM/format helpers and rank math |
| `public/js/night1.js` | Night 1 game logic: renders emails, hover inspection, flagging, scoring, clock |
| `public/js/night2.js`, `public/js/night3.js` | Night 2 (terminal) and Night 3 (SIEM log hunt) game logic |
| `public/js/night4.js` | Night 4 (lockdown): real-time clock, firewall and DNS boards, change requests, runbook, report |
| `public/js/lockdown/` | Night 4's rule engine (`policy.js`, pure, no DOM), drag-and-drop boards and the animated network map |
| `public/js/night5.js` | Night 5 (full incident): mail queue, shell, SIEM, response console, strikes, and the finale report |
| `public/js/incident/engine.js` | Night 5's rules: response actions, attack waves, strikes, broken services (pure, no DOM) |
| `public/js/phone.js`, `public/js/calls.js` | The desk phone (browser speech, subtitles, choices) and the Voicemail window |
| `public/js/fx.js` | CRT screen effects: TV static, glitches, boot, title cards, pager |
| `public/js/loghunt/logs.js` | Night 3's log generator and search engine (pure, no DOM) |
| `public/js/casefile.js`, `public/js/report.js` | Case file panel and end-of-shift report pieces shared by Nights 2, 3 and 5 |
| `public/js/terminal/` | Night 2's simulated, read-only shell and fake file system (no real commands run) |
| `public/js/answers.js` | Case-file answer validation and SHA-256 checking |
| `public/js/storage.js` | Saved progress in localStorage, wrapped in try/catch and validated on read |
| `public/data/night1.json` to `night5.json` | Night content and difficulty config |
| `public/data/calls.json` | Phone calls shared across nights (the first-time welcome call) |
| `public/404.html` | Not-found page |
| `scripts/hash-answer.js` | Prints the hash of a case-file answer for the night data |
| `test/` | Unit tests (`npm test`, Node's built-in test runner); `test/night4-play.mjs` and `test/night5-play.mjs` play Nights 4 and 5 in jsdom, and `test/phone-chain-play.mjs` checks chained phone calls (see their headers) |
