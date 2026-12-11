/**
 * A drag-and-drop board: an ordered list on one side (the firewall policy,
 * ns1's enforced cards, the runbook) and a library of cards on the other.
 *
 * Drag a card by its grip (or anywhere on it with a mouse) into the list
 * to add it at that spot, within the list to reorder it, or back to the
 * library to take it out. Every move also has buttons (Add, Up, Down,
 * Remove), so the board works with a keyboard, a screen reader, or a
 * phone. Changes are announced in a live region.
 *
 * The board only edits a list of ids; whoever owns it decides what the
 * cards mean. Card contents come from a render function that must use
 * textContent (see ui.js el()).
 */

import { el } from "../ui.js";
import { play } from "../sound.js";

const DRAG_START_PX = 5;

export function createBoard({ list, library, cards, render, name = "card", max = Infinity, announce, onChange }) {
  let ids = [];
  let locked = false;
  let drag = null;

  const say = (text) => announce?.(text);
  const labelOf = (id) => cards.get(id)?.name ?? id;

  function change(next, message) {
    ids = next;
    draw();
    onChange?.(ids.slice());
    if (message) say(message);
  }

  function add(id, at = ids.length) {
    if (locked || ids.includes(id)) return;
    if (ids.length >= max) {
      say(`The list is full. Remove a ${name} first.`);
      play("unflag");
      return;
    }
    const next = ids.slice();
    next.splice(Math.max(0, Math.min(at, next.length)), 0, id);
    play("flag");
    change(next, `Added ${labelOf(id)} at position ${next.indexOf(id) + 1} of ${next.length}.`);
  }

  function remove(id) {
    if (locked || !ids.includes(id)) return;
    play("unflag");
    change(
      ids.filter((x) => x !== id),
      `Removed ${labelOf(id)}.`,
    );
  }

  function move(id, to) {
    if (locked) return;
    const from = ids.indexOf(id);
    if (from < 0) return;
    const target = Math.max(0, Math.min(to, ids.length - 1));
    if (target === from) return;
    const next = ids.slice();
    next.splice(from, 1);
    next.splice(target, 0, id);
    play("flag");
    change(next, `Moved ${labelOf(id)} to position ${target + 1} of ${next.length}.`);
  }

  /* ---------- Drawing ---------- */

  function button(text, label, onClick, disabled = false) {
    const b = el("button", { className: "btn btn-small bcard-btn", text, attrs: { type: "button", "aria-label": label } });
    b.disabled = disabled || locked;
    b.addEventListener("click", onClick);
    return b;
  }

  function cardNode(id, where, index) {
    const card = cards.get(id);
    const grip = el("span", { className: "bcard-grip", attrs: { "aria-hidden": "true" } });
    const controls =
      where === "list"
        ? [
            button("Up", `Move ${card.name} up`, () => move(id, index - 1), index === 0),
            button("Down", `Move ${card.name} down`, () => move(id, index + 1), index === ids.length - 1),
            button("Remove", `Remove ${card.name}`, () => remove(id)),
          ]
        : [button("Add", `Add ${card.name}`, () => add(id), ids.length >= max)];
    const node = el("li", { className: `bcard${card.className ? ` ${card.className}` : ""}${locked ? " is-locked" : ""}` }, [
      grip,
      where === "list" ? el("span", { className: "bcard-pos mono", text: String(index + 1) }) : null,
      el("div", { className: "bcard-body" }, [render(card, where)]),
      el("div", { className: "bcard-controls" }, controls),
    ].filter(Boolean));
    node.dataset.id = id;
    node.dataset.where = where;
    return node;
  }

  function draw() {
    list.replaceChildren(...ids.map((id, i) => cardNode(id, "list", i)));
    const rest = [...cards.keys()].filter((id) => !ids.includes(id) && !cards.get(id).hidden);
    library.replaceChildren(...rest.map((id) => cardNode(id, "library", 0)));
    list.classList.toggle("is-empty", ids.length === 0);
    library.classList.toggle("is-empty", rest.length === 0);
  }

  /* ---------- Dragging ---------- */

  function zoneAt(x, y) {
    const hit = document.elementFromPoint(x, y);
    if (!hit) return null;
    if (list.contains(hit) || hit.closest?.(`[data-drop-for="${list.id}"]`)) return "list";
    if (library.contains(hit) || hit.closest?.(`[data-drop-for="${library.id}"]`)) return "library";
    return null;
  }

  function indexAt(y) {
    const items = [...list.children].filter((n) => n.classList.contains("bcard") && n.dataset.id !== drag.id);
    for (let i = 0; i < items.length; i++) {
      const r = items[i].getBoundingClientRect();
      if (y < r.top + r.height / 2) return i;
    }
    return items.length;
  }

  function placeMarker(index) {
    drag.marker.remove();
    const items = [...list.children].filter((n) => n.classList.contains("bcard") && n.dataset.id !== drag.id);
    if (index >= items.length) list.append(drag.marker);
    else list.insertBefore(drag.marker, items[index]);
  }

  function onPointerDown(event) {
    if (locked || event.button > 0) return;
    const node = event.target.closest(".bcard");
    if (!node || event.target.closest("button")) return;
    const onGrip = event.target.closest(".bcard-grip");
    if (event.pointerType !== "mouse" && !onGrip) return; // touch scrolls unless you use the grip
    drag = { id: node.dataset.id, from: node.dataset.where, node, startX: event.clientX, startY: event.clientY, pointerId: event.pointerId, active: false };
    node.setPointerCapture?.(event.pointerId);
  }

  function begin(event) {
    const rect = drag.node.getBoundingClientRect();
    drag.active = true;
    drag.offsetX = event.clientX - rect.left;
    drag.offsetY = event.clientY - rect.top;
    drag.ghost = drag.node.cloneNode(true);
    drag.ghost.classList.add("bcard-ghost");
    drag.ghost.setAttribute("aria-hidden", "true");
    drag.ghost.style.width = `${rect.width}px`;
    document.body.append(drag.ghost);
    drag.marker = el("li", { className: "bcard-marker", attrs: { "aria-hidden": "true" } });
    drag.node.classList.add("is-dragging");
    list.classList.add("is-drop-ready");
    library.classList.add("is-drop-ready");
  }

  function onPointerMove(event) {
    if (!drag || event.pointerId !== drag.pointerId) return;
    if (!drag.active) {
      if (Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < DRAG_START_PX) return;
      begin(event);
    }
    event.preventDefault();
    drag.ghost.style.left = `${event.clientX - drag.offsetX}px`;
    drag.ghost.style.top = `${event.clientY - drag.offsetY}px`;
    const zone = zoneAt(event.clientX, event.clientY);
    list.classList.toggle("is-drop-over", zone === "list");
    library.classList.toggle("is-drop-over", zone === "library" && drag.from === "list");
    if (zone === "list") placeMarker(indexAt(event.clientY));
    else drag.marker.remove();
  }

  function finishDrag(event, cancelled = false) {
    if (!drag || event.pointerId !== drag.pointerId) return;
    const d = drag;
    drag = null;
    if (!d.active) return;
    const zone = cancelled ? null : zoneAt(event.clientX, event.clientY);
    let index = 0;
    if (zone === "list") {
      drag = d; // indexAt reads drag.id
      index = indexAt(event.clientY);
      drag = null;
    }
    d.ghost.remove();
    d.marker.remove();
    d.node.classList.remove("is-dragging");
    for (const z of [list, library]) z.classList.remove("is-drop-ready", "is-drop-over");
    if (zone === "list" && d.from === "library") add(d.id, index);
    else if (zone === "list" && d.from === "list") move(d.id, index);
    else if (zone === "library" && d.from === "list") remove(d.id);
    else draw();
  }

  for (const zone of [list, library]) {
    zone.addEventListener("pointerdown", onPointerDown);
    zone.addEventListener("pointermove", onPointerMove);
    zone.addEventListener("pointerup", (e) => finishDrag(e));
    zone.addEventListener("pointercancel", (e) => finishDrag(e, true));
    zone.addEventListener("lostpointercapture", (e) => {
      if (drag && e.pointerId === drag.pointerId) finishDrag(e, true);
    });
  }

  return {
    get: () => ids.slice(),
    set(next) {
      ids = next.filter((id) => cards.has(id)).slice(0, max);
      draw();
    },
    setLocked(on) {
      locked = on;
      draw();
    },
    redraw: draw,
    add,
  };
}
