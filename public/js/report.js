/**
 * Pieces of the end-of-shift report shared by the forensic nights (2 and 3):
 * the case-file review and the attack timeline.
 *
 * Security note: every string goes in through el(), so textContent only.
 */

import { el, tag, plural, signed } from "./ui.js";
import { describeResponse } from "./casefile.js";

/** Pass or Fail for every answer, with what the player wrote and where the evidence was. */
export function renderReview({ list, summary }, questions, grades, responses, xp) {
  const wrong = grades.filter((g) => !g.correct).length;
  summary.textContent = wrong
    ? `${plural(wrong, "answer")} to follow up on. Each one shows where the evidence was.`
    : "Every answer checks out. Nothing to follow up on.";

  list.replaceChildren(
    ...questions.map((q, i) => {
      const grade = grades[i];
      const written = describeResponse(q, responses[q.id]);
      let answerLine = `Your answer: ${written}`;
      if (grade.blank) answerLine = "Your answer: left blank";
      else if (grade.error) answerLine = `Your answer: ${written} (not accepted: ${grade.error})`;

      const head = el("div", { className: "review-head" }, [
        grade.correct ? tag("Pass", "ok") : tag("Fail", "fail"),
        el("span", { text: `Question ${i + 1}` }),
        el("span", { text: `${signed(grade.correct ? xp.correctAnswer : xp.wrongAnswer)} XP` }),
      ]);
      const body = el("div", { className: "review-body" }, [
        el("h3", { text: q.label }),
        el("p", { className: "review-prompt", text: q.prompt }),
        el("p", { className: `review-answer ${grade.correct ? "is-pass" : "is-fail"}`, text: answerLine }),
        el("p", { className: "review-label", text: "Where the evidence was" }),
        el("p", { className: "review-evidence mono", text: q.evidence }),
        el("p", { className: "review-why", text: q.explanation }),
      ]);
      return el("li", { className: `review-item${grade.correct ? " is-pass" : ""}` }, [head, body]);
    }),
  );
}

/** The real sequence of events. Steps tied to a clue say whether the player saw that evidence. */
export function renderTimeline(list, timeline, seen, { seenText = "Seen", unseenText = "Not seen" } = {}) {
  list.replaceChildren(
    ...timeline.map((step) => {
      const meta = [el("span", { className: "timeline-source", text: step.source })];
      if (step.clue) meta.unshift(seen.has(step.clue) ? tag(seenText, "ok") : tag(unseenText, "muted"));
      return el("li", { className: `timeline-step${step.clue && seen.has(step.clue) ? " is-seen" : ""}` }, [
        el("span", { className: "timeline-time mono", text: step.time }),
        el("div", { className: "timeline-body" }, [el("p", { text: step.text }), el("p", { className: "timeline-meta" }, meta)]),
      ]);
    }),
  );
}
