/**
 * Regression check for a phone bug seen in a real browser: a call that chains
 * straight into a second call (the "call back on the directory number" choice)
 * stuck on "Ringing" with no buttons, because the first call's queued close
 * event ended the second call. Browsers queue the dialog close event, so this
 * stub does too. Needs jsdom:
 *
 *   npm install --no-save jsdom
 *   node test/phone-chain-play.mjs
 */
import { JSDOM } from "jsdom";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
const repo = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const dom = new JSDOM(readFileSync(`${repo}/public/index.html`, "utf8"), { url: "https://soc.example/", pretendToBeVisual: true });
const { window } = dom;
const D = window.HTMLDialogElement.prototype;
D.showModal = function () { this.open = true; };
// Real browsers queue the close event as a task; mimic that.
D.close = function () { if (!this.open) return; this.open = false; setTimeout(() => this.dispatchEvent(new window.Event("close")), 0); };
window.HTMLCanvasElement.prototype.getContext = () => null;
window.matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} });
window.speechSynthesis = undefined; window.AudioContext = undefined;
for (const k of ["window","document","localStorage","HTMLElement","Event","requestAnimationFrame","cancelAnimationFrame","matchMedia"]) Object.defineProperty(globalThis, k, { value: window[k], configurable: true, writable: true });
const phone = await import(pathToFileURL(`${repo}/public/js/phone.js`));
phone.initPhone();
const $ = (id) => window.document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const A = { caller: "Service Desk", lines: [{ text: "hi" }] };
const B = { caller: "Dana Okafor", outgoing: true, lines: [{ text: "hello" }, { text: "bye" }] };
const pa = phone.placeCall(A);
await sleep(10); $("phone-answer").click();
while ($("phone-close").hidden) await sleep(20);
const pb = phone.placeCall(B);
await sleep(10);
$("phone-close").click();
await pa;
const t = Date.now();
while ($("phone-close").hidden && Date.now() - t < 15000) await sleep(50);
const ok = $("phone-transcript").children.length === 2 && /hung up/.test($("phone-status").textContent);
console.log(ok ? "ok:" : "FAIL:", "chained call", $("phone-status").textContent, "| lines:", $("phone-transcript").children.length, "| onCall:", phone.isOnCall(), "| dialog open:", $("phone-dialog").open);
process.exit(ok ? 0 : 1);
