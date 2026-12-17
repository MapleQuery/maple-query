/**
 * How chat and the notebook divide the work. One switch, so the decision
 * is easy to reverse.
 *
 * `true` (the shipped default): the notebook is the workspace. A chat
 * answer's primary action is **Open in notebook** — it lands the
 * question, the cited answer and its charts in the conversation's
 * notebook and goes there — and the notebook has its own ask bar, so the
 * next question can be asked without going back.
 *
 * `false`: the earlier arrangement. Chat stays where you are; the answer
 * is *added* to a notebook and a link appears. The notebook has no ask
 * bar beyond its query blocks.
 *
 * Chat itself stays the place to start: it keeps multi-turn context
 * (follow-ups, clarifications), which a notebook question does not.
 */
export const NOTEBOOK_FIRST = true;
