/**
 * Covers a real-time console while its clock is paused, so Pause stops the
 * shift instead of giving free time to work. The clock bar stays usable.
 */

import { el } from "./ui.js";

export function setPauseCover(body, paused) {
  if (!body) return;
  body.classList.toggle("is-paused", paused);
  let note = body.querySelector(":scope > .n4-paused-note");
  if (!note) {
    note = el("p", { className: "n4-paused-note", text: "Paused. Press Resume to get back to work.", attrs: { role: "status" } });
    body.querySelector(":scope > .n4-top")?.after(note);
  }
  note.hidden = !paused;
  for (const node of body.children) {
    if (node.classList.contains("n4-top") || node === note) continue;
    node.inert = paused;
  }
}
