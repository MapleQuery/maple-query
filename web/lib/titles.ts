/**
 * Notebook titles: a short human headline made from a question, by rule.
 *
 * A notebook used to be titled with its first question cut at 60
 * characters with "…" stored in it, which then sat directly above the
 * same question as a heading. A title is a headline, not a question:
 * "Which federal departments spent the most on travel in 2024-25?" is
 * "Federal department travel spending, 2024–25".
 *
 * No model call: the rules below cover the question forms the app sees
 * most ("which X spent the most on Y", "what was the X", "how much did
 * X spend", "how has X changed"), and anything else keeps its words with
 * the question form taken off. Never truncated with "…".
 */

const MAX_TITLE = 90;

/** "2024-25" → "2024–25", "2015-2024" → "2015–2024". */
function dashYears(s: string): string {
  return s.replace(/\b((?:19|20)\d{2})\s*[-–]\s*((?:19|20)?\d{2})\b/g, "$1–$2");
}

function capitalize(s: string): string {
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
}

/** "federal departments" → "federal department": a plural used as a modifier. */
function asModifier(s: string): string {
  const words = s.replace(/^(?:the|all|which)\s+/i, "").split(" ");
  const last = words[words.length - 1] ?? "";
  if (/ies$/i.test(last)) words[words.length - 1] = last.replace(/ies$/i, "y");
  else if (/[^s]s$/i.test(last) && last.length > 3) words[words.length - 1] = last.slice(0, -1);
  return words.join(" ");
}

const AUX = "(?:did|does|do|has|have|had|is|are|was|were|will|would|can|could)";

/** The question with its question form taken off, as a noun phrase. */
function rephrase(s: string): string {
  let m: RegExpExecArray | null;

  // "Which federal departments spent the most on travel" → "Federal department travel spending"
  m = /^(?:which|what)\s+(.+?)\s+(?:spent|spend|spends|have spent|has spent)\s+(?:the\s+)?(?:most|least|more|less)?\s*on\s+(.+)$/i.exec(s);
  // A short topic reads as a noun ("travel spending"); a longer one after
  // "on" ("spending on professional services contracts").
  if (m) return m[2].split(" ").length <= 2 ? `${asModifier(m[1])} ${m[2]} spending` : `${asModifier(m[1])} spending on ${m[2]}`;

  // "How much did Doug Ford's office spend on travel" → "Doug Ford's office spending on travel"
  m = new RegExp(`^how much(?: money)?\\s+${AUX}\\s+(.+?)\\s+(?:spend|spent)(?:\\s+on\\s+(.+))?$`, "i").exec(s);
  if (m) return m[2] ? `${m[1]} spending on ${m[2]}` : `${m[1]} spending`;

  // "How has food inflation changed since 2015" → "Change in food inflation since 2015"
  m = new RegExp(
    `^how\\s+${AUX}\\s+(.+?)\\s+(?:changed?|grown|grow|risen|rise|fallen|fall|evolved?|moved?|trended|trend)(\\s+.*)?$`,
    "i",
  ).exec(s);
  if (m) return `Change in ${m[1]}${m[2] ?? ""}`;

  // "How many X are/were …" → "Number of X …"
  m = new RegExp(`^how many\\s+(.+?)\\s+${AUX}(?:\\s+there)?(\\s+.*)?$`, "i").exec(s) ?? /^how many\s+(.+)$/i.exec(s);
  if (m) return `Number of ${m[1]}${m[2] ?? ""}`;

  // "What travel expenses has X disclosed" → "Travel expenses disclosed by X"
  m = new RegExp(`^(?:which|what)\\s+(.+?)\\s+(?:has|have|did|does|do)\\s+(.+?)\\s+(\\w+ed)$`, "i").exec(s);
  if (m) return `${m[1]} ${m[3]} by ${m[2]}`;

  // "What was the CPI inflation rate in Canada" → "CPI inflation rate in Canada"
  m = /^(?:what|who|which)\s+(?:is|are|was|were)\s+(?:the\s+)?(.+)$/i.exec(s);
  if (m) return m[1];

  // "Which provinces are spending most on health" → "Provinces spending most on health"
  m = /^(?:which|what)\s+(.+?)\s+(?:is|are|was|were)\s+(.+)$/i.exec(s);
  if (m) return `${m[1]} ${m[2]}`;

  // "Show me / list / give me / tell me (about) …"
  m = /^(?:(?:can|could|would)\s+you\s+)?(?:please\s+)?(?:show|list|give|tell|find|get|compare|summari[sz]e)(?:\s+me)?(?:\s+about)?\s+(?:the\s+|all\s+)?(.+)$/i.exec(s);
  if (m) return /^compare/i.test(s.replace(/^(?:can|could|would)\s+you\s+/i, "")) ? `Comparison of ${m[1]}` : m[1];

  // "Which ministers claimed the most" → "Ministers that claimed the most"
  m = /^(?:which|what)\s+(.+?)\s+(\w+ed\b.*)$/i.exec(s);
  if (m) return `${m[1]} that ${m[2]}`;
  m = /^(?:which|what)\s+(.+)$/i.exec(s);
  if (m) return m[1];

  // "Is / Are / Does / Did …": keep the words, without the question form.
  return s.replace(new RegExp(`^${AUX}\\s+`, "i"), "");
}

/**
 * A short human title for a question, by rule: no "…", no model.
 *
 * "Which federal departments spent the most on travel in 2024-25?" →
 * "Federal department travel spending, 2024–25".
 */
export function titleFromQuestion(question: string): string {
  // The question is the headline; a note after it ("…in 2023-24? Top
  // 10.", "…? Use CPI.") is an instruction to the agent, not the topic.
  const asked = question.replace(/\s+/g, " ").trim();
  const q = /^([^?]{8,}\?)\s+\S/.exec(asked);
  let s = dashYears(q ? q[1] : asked)
    .replace(/^(what|who|where|how|which)['’]s\b/i, "$1 is")
    .replace(/[?!.…\s]+$/, "")
    .trim();
  if (!s) return "Untitled notebook";

  // ", by quarter" / " broken down by department" at the end.
  let by = "";
  const bm = /,?\s+(?:broken down\s+)?(by\s+[\w-]+(?:\s+(?:and|or)\s+[\w-]+)?)$/i.exec(s);
  if (bm) {
    by = bm[1].toLowerCase();
    s = s.slice(0, bm.index).trim();
  }

  // "… in 2024–25" / "for fiscal 2025" / "in Q2 2024" at the end becomes ", 2024–25".
  let period = "";
  const pm = /,?\s+(?:in|for|during)\s+(?:the\s+)?((?:fiscal(?:\s+year)?\s+|FY\s*)?(?:Q[1-4]\s+)?(?:19|20)\d{2}(?:–(?:19|20)?\d{2})?)$/i.exec(s);
  if (pm) {
    period = pm[1].replace(/^fiscal(?:\s+year)?\s+/i, "").replace(/^FY\s*/i, "");
    s = s.slice(0, pm.index).trim();
  }

  let body = rephrase(s).trim().replace(/[,;:]$/, "");
  if (!body) body = s;
  let title = capitalize(body);
  if (period) title += `, ${period}`;
  if (by) title += `, ${by}`;
  return shorten(title);
}

/** Over the limit: cut at the last clause boundary, else between words. Never "…". */
function shorten(title: string): string {
  if (title.length <= MAX_TITLE) return title;
  const head = title.slice(0, MAX_TITLE);
  const clause = Math.max(head.lastIndexOf(", "), head.lastIndexOf(" and "), head.lastIndexOf(" compared "));
  if (clause > 40) return head.slice(0, clause).replace(/[,;:\s]+$/, "");
  const space = head.lastIndexOf(" ");
  return (space > 40 ? head.slice(0, space) : head).replace(/[,;:\s]+$/, "");
}

/** Lower case, letters and digits only: to tell "the same words" apart from punctuation. */
function normal(s: string): string {
  return s
    .toLowerCase()
    .replace(/[–-]/g, "-")
    .replace(/[^\p{L}\p{N}-]+/gu, " ")
    .trim();
}

/**
 * True when a title says what the question says (or is the question cut
 * with "…"): the question under it is then a subtitle, not a second
 * heading with the same words.
 */
export function titleRepeatsQuestion(title: string, question: string): boolean {
  const t = normal(title);
  const q = normal(question);
  if (!t || !q) return false;
  if (t === q) return true;
  return /…\s*$/.test(title) && q.startsWith(t);
}

/**
 * A stored title, cleaned: a title cut with "…" from one of the
 * notebook's questions, or the first question word for word (the title
 * an older build gave a notebook made from chat), becomes that
 * question's headline; any other trailing "…" goes. Anything else is
 * the author's and is kept: with no record of who wrote a title, only
 * an exact copy of the first question is taken to be the app's.
 */
export function cleanNotebookTitle(title: string, questions: string[]): string {
  const t = (title ?? "").trim();
  const first = questions[0]?.trim() ?? "";
  if (first && t === first) return titleFromQuestion(first);
  if (!/…$/.test(t)) return t || "Untitled notebook";
  const stem = t.slice(0, -1).trimEnd();
  const q = questions.find((x) => x.trim().startsWith(stem));
  if (q) return titleFromQuestion(q);
  return stem.replace(/[,;:\s]+$/, "") || "Untitled notebook";
}

/**
 * The title for a new notebook made from chat. A conversation's title is
 * its first question (cut with "…"), so one that is a question becomes a
 * headline; a title someone wrote is kept.
 */
export function notebookTitleFor(proposed: string | undefined, questions: string[]): string {
  const p = (proposed ?? "").trim();
  const first = questions[0]?.trim() ?? "";
  if (!p || p === "New conversation" || p === "Untitled notebook") return first ? titleFromQuestion(first) : "Untitled notebook";
  if (/…$/.test(p)) return cleanNotebookTitle(p, questions);
  if (questions.some((q) => normal(q) === normal(p))) return titleFromQuestion(p);
  return p;
}
