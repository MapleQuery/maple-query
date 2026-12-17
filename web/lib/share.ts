/**
 * What a share link shows (docs/design/accounts-postgres.md §5): the
 * public projection of a notebook, made on the server when the link is
 * created or updated, and the only thing stored in `shares.snapshot`.
 * The full document is never stored in, or served from, a share.
 *
 * | Kept | Dropped |
 * |---|---|
 * | title, createdAt | id, updatedAt, source.conversationId, every block's conversationId |
 * | blocks not hidden (the export's filter) | hidden blocks (a hidden question a kept chart draws from keeps only its data) |
 * | the answer as exported (edits applied, hidden parts removed) and its "Edited" mark | the original text of an edited answer, versions, answerNo, rerun state |
 * | citations, sources, datasets, rows, SQL, package ids and titles | suggestions, errorMessage, autoRun, scopePackageIds, legacy chart, hiddenChunks |
 * | chart blocks and their overrides | owner, revision, share list (never in the document) |
 *
 * Every field of every block type is classified in `FIELDS` below;
 * tests/share.test.ts fails if a stored field is added without a decision.
 */
import { citedSources } from "./turn-to-block";
import { exportAnswerText, isAnswerEdited, originalAnswerText } from "./answer-edit";
import type {
  StoredNotebook,
  StoredNotebookBlock,
  StoredNotebookBlockChart,
  StoredNotebookBlockProse,
  StoredNotebookBlockQuery,
} from "./storage";

type Decision = "keep" | "drop" | "transform";

/** Every stored field, by block type, and what a share does with it. */
export const FIELDS = {
  notebook: {
    schemaVersion: "keep",
    id: "transform", // replaced by "shared"
    title: "keep",
    createdAt: "keep",
    updatedAt: "transform", // set to createdAt
    blocks: "transform",
    source: "drop",
  },
  prose: { id: "keep", type: "keep", hidden: "drop", markdown: "keep" },
  chart: {
    id: "keep",
    type: "keep",
    hidden: "drop",
    sourceBlockId: "keep",
    overrides: "keep",
    datasetId: "keep",
    answerTable: "keep",
    detached: "drop",
  },
  query: {
    id: "keep",
    type: "keep",
    hidden: "transform", // kept only on a data-only source of a kept chart
    question: "keep",
    conversationId: "drop",
    state: "transform", // always "done"
    scopePackageIds: "drop",
    suggestions: "drop",
    chart: "drop",
    result: "transform", // the answer as exported; see projectQuery
    errorMessage: "drop",
    autoRun: "drop",
    editedText: "drop",
    hiddenChunks: "drop",
    answerNo: "drop",
    versions: "drop",
    rerun: "drop",
    rerunNotice: "drop",
    shared: "keep", // set here: { edited }
  },
  result: {
    assistantText: "transform", // replaced by the answer as exported
    sql: "keep",
    rows: "keep",
    packageIds: "keep",
    packageTitles: "keep",
    sources: "transform", // the ones the original answer cited
    datasets: "keep",
  },
} as const satisfies Record<string, Record<string, Decision>>;

function projectQuery(b: StoredNotebookBlockQuery, dataOnly: boolean): StoredNotebookBlockQuery {
  const r = b.result;
  const out: StoredNotebookBlockQuery = {
    id: b.id,
    type: "query",
    question: dataOnly ? "" : b.question,
    conversationId: "",
    state: "done",
  };
  if (dataOnly) out.hidden = true;
  if (r) {
    out.result = {
      // The text a reader of the export would see; for a data-only
      // source of a chart, none.
      assistantText: dataOnly ? "" : exportAnswerText(b),
      sql: r.sql,
      rows: r.rows,
      packageIds: r.packageIds,
      ...(r.packageTitles ? { packageTitles: r.packageTitles } : {}),
      // Cited from the answer as returned (an edit cannot add or drop a
      // source), then frozen, because the original text doesn't travel.
      ...(r.sources ? { sources: citedSources(originalAnswerText(b), r.sources) } : {}),
      ...(r.datasets ? { datasets: r.datasets } : {}),
    };
  }
  out.shared = { edited: !dataOnly && isAnswerEdited(b) };
  return out;
}

export function projectForShare(nb: StoredNotebook): StoredNotebook {
  const kept = nb.blocks.filter((b) => !b.hidden);
  const chartSources = new Set(
    kept.filter((b): b is StoredNotebookBlockChart => b.type === "chart").map((b) => b.sourceBlockId),
  );
  const blocks: StoredNotebookBlock[] = [];
  for (const b of nb.blocks) {
    if (b.type === "query") {
      if (!b.hidden) blocks.push(projectQuery(b, false));
      else if (chartSources.has(b.id)) blocks.push(projectQuery(b, true));
    } else if (b.hidden) {
      continue;
    } else if (b.type === "prose") {
      const p: StoredNotebookBlockProse = { id: b.id, type: "prose", markdown: b.markdown };
      blocks.push(p);
    } else {
      const c: StoredNotebookBlockChart = { id: b.id, type: "chart", sourceBlockId: b.sourceBlockId };
      if (b.overrides) c.overrides = b.overrides;
      if (b.datasetId) c.datasetId = b.datasetId;
      if (b.answerTable !== undefined) c.answerTable = b.answerTable;
      blocks.push(c);
    }
  }
  return {
    ...(nb.schemaVersion !== undefined ? { schemaVersion: nb.schemaVersion } : {}),
    id: "shared",
    title: nb.title,
    createdAt: nb.createdAt,
    updatedAt: nb.createdAt,
    blocks,
  };
}
