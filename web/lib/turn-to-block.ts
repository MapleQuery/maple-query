/**
 * Moving work from chat into a notebook.
 *
 * A chat answer already holds everything a finished notebook block
 * needs: the question, the answer text, the SQL that ran, its rows, and
 * the sources it cited. Carrying that across as a *completed* block,
 * rather than a draft to re-run, is what makes "add to notebook" free:
 * no second turn, no second bill, and the numbers in the notebook are
 * exactly the numbers the user just read.
 */

import { inferChartSpec } from "./chart";
import { cellText, cellValue } from "./fields";
import {
  datasetsFromFrames,
  pivotSourceRows,
  type ResultDataset,
  type SourceFrame,
  type SqlFrame,
} from "./datasets";
import {
  notebooks,
  type EvidenceCard,
  type StoredConversation,
  type StoredNotebook,
  type StoredNotebookBlock,
  type StoredNotebookBlockQuery,
  type StoredSource,
} from "./storage";
import { truncate, uuid } from "./utils";

export interface TurnSnapshot {
  question: string;
  assistantText: string;
  cards: EvidenceCard[];
}

const DATASET_LINK_RE = /\/datasets\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;

/** Package ids the answer actually cites, in citation order. */
export function citedPackageIds(text: string): string[] {
  const seen = new Set<string>();
  for (const m of text.matchAll(DATASET_LINK_RE)) seen.add(m[1].toLowerCase());
  return Array.from(seen);
}

/** Moved to `lib/datasets.ts`; re-exported for existing callers. */
export { pivotSourceRows };

interface CardPayload {
  kind?: string;
  candidates?: { package_id?: string; title?: string | null }[];
  guard?: { accepted?: boolean; sql_final?: string };
  sql?: string;
  executed?: { rows?: Record<string, unknown>[] };
  tableId?: string;
  source?: string;
  title?: string;
  url?: string;
  rows?: Record<string, unknown>[];
  request?: Record<string, unknown>;
  coverage?: Record<string, unknown> | null;
}

/** The last result the turn produced, and every source it read. */
export function resultFromCards(
  assistantText: string,
  cards: EvidenceCard[],
): NonNullable<StoredNotebookBlockQuery["result"]> {
  let sql = "";
  let rows: Record<string, unknown>[] = [];
  const titles: Record<string, string> = {};
  const sources: StoredSource[] = [];
  const frames: SourceFrame[] = [];
  const sqlFrames: SqlFrame[] = [];
  for (const card of cards) {
    const p = card.payload as CardPayload;
    if (p.kind === "datasets_ranked") {
      for (const c of p.candidates ?? []) {
        const t = c.title?.trim();
        if (c.package_id && t) titles[c.package_id] = t;
      }
    } else if (p.kind === "sql_generated" && p.guard?.accepted) {
      sql = p.guard.sql_final ?? p.sql ?? "";
      if (p.executed?.rows?.length) {
        rows = p.executed.rows;
        sqlFrames.push({ sql, rows: p.executed.rows });
      }
    } else if (p.kind === "source_data" && p.tableId && p.url) {
      if (!sources.some((s) => s.tableId === p.tableId)) {
        sources.push({
          tableId: p.tableId,
          title: p.title ?? p.tableId,
          url: p.url,
          source: p.source,
        });
      }
      // Whichever result arrived last is the block's table: the model
      // fetches what it answers from after it has looked around.
      if (p.rows?.length) {
        rows = p.source === "statcan" ? pivotSourceRows(p.rows) : p.rows;
        frames.push({
          source: p.source ?? "",
          tableId: p.tableId,
          title: p.title ?? p.tableId,
          url: p.url,
          request: p.request,
          rows: p.rows,
          coverage: p.coverage,
        });
      }
    }
  }
  const datasets = datasetsFromFrames(frames, sqlFrames);
  // The primary rows are the last dataset's, by the same rule as above,
  // and the same array so a chart of "rows" and of that dataset agree.
  const last = datasets[datasets.length - 1];
  if (last) rows = last.rows;
  const packageIds = citedPackageIds(assistantText);
  const packageTitles: Record<string, string> = {};
  for (const id of packageIds) if (titles[id]) packageTitles[id] = titles[id];
  return { assistantText, sql, rows, packageIds, packageTitles, sources, datasets };
}

export function blockFromTurn(turn: TurnSnapshot): StoredNotebookBlockQuery {
  return {
    type: "query",
    id: uuid(),
    question: turn.question,
    conversationId: uuid(),
    state: "done",
    result: resultFromCards(turn.assistantText, turn.cards),
  };
}

/** Most charts one answer brings with it. More is a dashboard nobody asked for. */
const MAX_AUTO_CHARTS = 3;

/**
 * The datasets worth a chart, best first: the one the answer was built
 * from (the last the model fetched) leads; anything with fewer than three
 * groups is left as a table unless it is all there is; the same table
 * sliced the same way twice is charted once.
 */
export function chartableDatasets(datasets: ResultDataset[]): ResultDataset[] {
  const scored = datasets
    .map((d, i) => {
      const spec = inferChartSpec(d.rows, {
        source: d.source,
        units: d.units,
        labels: d.labels,
        flags: d.flags,
        categoryNames: d.categoryNames,
      });
      if (!spec) return null;
      const groups = new Set(d.rows.map((r) => cellText(cellValue(r, spec.categoryColumn)))).size;
      return { d, i, spec, groups };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);
  const rich = scored.filter((x) => x.groups >= 3);
  const pool = rich.length > 0 ? rich : scored.slice(-1);
  // Of two reads of one table by the same grouping, the one with a row
  // per group is the plainer chart (no breakdown silently summed).
  const exact = (x: (typeof pool)[number]) => x.groups === x.d.rows.length;
  const picked = new Map<string, (typeof pool)[number]>();
  for (const x of [...pool].reverse()) {
    const key = `${x.d.source}|${x.d.tableId}|${x.spec.categoryColumn}|${x.spec.seriesColumns.join(",")}`;
    const prev = picked.get(key);
    if (!prev) picked.set(key, x);
    else if (!exact(prev) && exact(x)) picked.set(key, x);
  }
  const out = [...picked.values()].map((x) => x.d).slice(0, MAX_AUTO_CHARTS);
  return out;
}

/** Chart blocks for a finished query block's datasets. */
export function chartBlocksFor(block: StoredNotebookBlockQuery): StoredNotebookBlock[] {
  const sets = block.result?.datasets ?? [];
  if (sets.length > 0) {
    return chartableDatasets(sets).map((d) => ({
      type: "chart" as const,
      id: uuid(),
      sourceBlockId: block.id,
      datasetId: d.id,
    }));
  }
  const rows = block.result?.rows ?? [];
  if (rows.length >= 3 && inferChartSpec(rows)) {
    return [{ type: "chart", id: uuid(), sourceBlockId: block.id }];
  }
  return [];
}

/** The query block, plus a chart of each dataset worth one. */
export function blocksFromTurn(turn: TurnSnapshot): StoredNotebookBlock[] {
  const block = blockFromTurn(turn);
  return [block, ...chartBlocksFor(block)];
}

/** Whether a notebook already holds this answer, so opening it again
 * goes there instead of adding a second copy. */
export function notebookHasTurn(nb: StoredNotebook | null, turn: TurnSnapshot): boolean {
  if (!nb) return false;
  return nb.blocks.some(
    (b) => b.type === "query" && b.question === turn.question && b.result?.assistantText === turn.assistantText,
  );
}

/**
 * Append turns to a notebook — an existing one, or a new one titled
 * after the first question. Returns the notebook written.
 */
export function addTurnsToNotebook(
  turns: TurnSnapshot[],
  target: { notebookId: string } | { newTitle?: string },
  from?: { conversationId: string; title: string },
): StoredNotebook {
  const now = new Date().toISOString();
  const existing = "notebookId" in target ? notebooks.load(target.notebookId) : null;
  const nb: StoredNotebook = existing ?? {
    id: "notebookId" in target ? target.notebookId : uuid(),
    title:
      ("newTitle" in target && target.newTitle) ||
      truncate(turns[0]?.question ?? "Untitled notebook", 60),
    createdAt: now,
    updatedAt: now,
    blocks: [],
  };
  const next: StoredNotebook = {
    ...nb,
    // The first conversation a notebook was built from stays its origin.
    source: nb.source ?? from,
    updatedAt: now,
    blocks: [...nb.blocks, ...turns.flatMap(blocksFromTurn)],
  };
  notebooks.save(next);
  return next;
}

/**
 * A saved conversation's turns, paired with their evidence. History
 * holds the text; evidence is keyed by turn id in insertion order, which
 * is also turn order.
 */
export function turnsFromConversation(
  c: StoredConversation,
): (TurnSnapshot & { id: string })[] {
  const out: (TurnSnapshot & { id: string })[] = [];
  const evidence = c.evidenceByTurnId ?? {};
  const turnIds = Object.keys(evidence);
  let turnIdx = 0;
  const h = c.history;
  let i = 0;
  while (i < h.length) {
    const msg = h[i];
    if (msg.role !== "user") {
      i += 1;
      continue;
    }
    const nextAssistant = h.findIndex((m, j) => j > i && m.role === "assistant");
    const reply =
      nextAssistant >= 0
        ? ((h[nextAssistant] as { content: string | null }).content ?? "")
        : "";
    const id = turnIds[turnIdx++] ?? uuid();
    out.push({ id, question: msg.content, assistantText: reply, cards: evidence[id] ?? [] });
    i = nextAssistant >= 0 ? nextAssistant + 1 : i + 1;
  }
  return out;
}

/** "Statistics Canada, <title> (table 18-10-0004-01)" or "open.canada.ca, <title>". */
/**
 * The sources an answer actually used: the ones its text links to (by
 * URL, or by StatCan table number). A tool the agent called and then did
 * not draw on is evidence of the search, not a source of the answer; it
 * stays in the data panel. With no text to check, or no link that
 * matches any of them, every source is shown.
 */
export function citedSources(text: string, sources: StoredSource[]): StoredSource[] {
  if (!text.trim()) return sources;
  const norm = (u: string) => u.replace(/^https?:\/\//, "").replace(/\/$/, "").toLowerCase();
  const body = text.toLowerCase();
  const linked = new Set(
    Array.from(text.matchAll(/\]\((https?:\/\/[^)\s]+)\)/g), (m) => norm(m[1])),
  );
  const used = sources.filter((s) => {
    if (s.url && (linked.has(norm(s.url)) || body.includes(norm(s.url)))) return true;
    // StatCan answers cite "(18-10-0005-01)" or a table link with the pid.
    if (s.source === "statcan" || !s.source) {
      const id = s.tableId.replace(/-/g, "");
      return body.includes(s.tableId.toLowerCase()) || body.includes(`pid=${id.slice(0, 8)}`) || body.includes(`pid=${id}`);
    }
    return false;
  });
  // An answer whose links match none of them (a reworded URL) keeps the
  // list rather than showing no sources at all.
  return used.length > 0 ? used : sources;
}

export function sourceCitation(s: StoredSource): string {
  if (s.source === "open.canada.ca" || s.source === "facts") return `open.canada.ca, ${s.title}`;
  if (s.source === "parliament") return `openparliament.ca, ${s.title}`;
  if (s.source === "curated") return s.title;
  return `Statistics Canada, ${s.title} (table ${s.tableId})`;
}
