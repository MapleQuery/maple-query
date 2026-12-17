/**
 * The stored notebook's shape, by version, and the one migration chain
 * that brings any older document up to date.
 *
 * A notebook is one JSON document: in `localStorage` today, and the
 * jsonb `doc` column of `notebooks` once accounts sync it
 * (`docs/design/accounts-postgres.md`, whose `schema_version` column
 * mirrors `schemaVersion` here). The client owns migrations; the server
 * checks only the envelope.
 *
 * Versions:
 *
 * - **1** (no `schemaVersion` field): everything up to PR #84. Charts
 *   may still be an inline `chart` field on a question (converted to
 *   chart blocks); titles may be a question cut with "…".
 * - **2**: `schemaVersion: 2`. Titles carry no stored "…" (a cut
 *   question becomes a short headline, `lib/titles.ts`). New optional
 *   fields, all absent in older documents and all meaning "as before"
 *   when absent: `hiddenChunks` on a question (parts of the answer kept
 *   out of the export) and `detached` on a chart (moves on its own,
 *   not with its question's section, `lib/sections.ts`).
 *
 * `migrateNotebook` is pure and idempotent: migrating a migrated
 * document returns it unchanged (and `changed: false`), so it can run on
 * every read. A document from a newer build is returned as it is, never
 * rewritten down.
 */

import type { StoredNotebook, StoredNotebookBlock } from "./storage";
import { cleanNotebookTitle } from "./titles";

export const NOTEBOOK_SCHEMA_VERSION = 2;

export interface MigrationResult {
  notebook: StoredNotebook;
  /** The version the document was stored in. */
  from: number;
  /** True when the document differs from what was stored (save it back). */
  changed: boolean;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Convert the older inline chart — a `chart` field on a query block —
 * into a chart block sitting just after it.
 *
 * Charts began as a property of a query block, which made them the one
 * thing in a notebook that could not be moved, removed, or placed
 * against a different question. The new block's id is derived from the
 * question's, so the conversion is deterministic. A notebook that never
 * had an inline chart is returned untouched, object identity included.
 */
export function migrateInlineCharts(nb: StoredNotebook): StoredNotebook {
  if (!nb.blocks.some((b) => b.type === "query" && b.chart)) return nb;

  const blocks: StoredNotebookBlock[] = [];
  for (const block of nb.blocks) {
    if (block.type !== "query" || !block.chart) {
      blocks.push(block);
      continue;
    }
    const { chart, ...rest } = block;
    blocks.push(rest);
    // The old shape's `hidden` meant "chart dismissed". A dismissed
    // chart becomes no chart block at all rather than a hidden one,
    // because hiding now means something else entirely.
    if (chart.hidden) continue;
    blocks.push({
      type: "chart",
      id: `${block.id}-chart`,
      sourceBlockId: block.id,
      ...(chart.type || chart.categoryColumn || chart.valueColumn
        ? {
            overrides: {
              ...(chart.type ? { type: chart.type } : {}),
              ...(chart.categoryColumn ? { categoryColumn: chart.categoryColumn } : {}),
              ...(chart.valueColumn ? { valueColumn: chart.valueColumn } : {}),
            },
          }
        : {}),
    });
  }
  return { ...nb, blocks };
}

/** Version 1 → 2: inline charts become blocks, cut titles become headlines. */
function v1to2(nb: StoredNotebook): StoredNotebook {
  const charted = migrateInlineCharts(nb);
  const questions = charted.blocks.flatMap((b) => (b.type === "query" ? [b.question] : []));
  return { ...charted, schemaVersion: 2, title: cleanNotebookTitle(charted.title, questions) };
}

/**
 * Any stored notebook, in the current shape. Accepts whatever came out
 * of storage (or a request body): a document missing its blocks gets an
 * empty list rather than taking the page down.
 */
export function migrateNotebook(raw: unknown): MigrationResult {
  const doc = isObject(raw) ? raw : {};
  const stored = typeof doc.schemaVersion === "number" && Number.isInteger(doc.schemaVersion) ? doc.schemaVersion : 1;
  const blocks = Array.isArray(doc.blocks) ? (doc.blocks.filter(isObject) as unknown as StoredNotebookBlock[]) : [];
  const shapeFixed = !Array.isArray(doc.blocks) || blocks.length !== (doc.blocks as unknown[]).length || typeof doc.title !== "string";
  let nb = {
    ...(doc as unknown as StoredNotebook),
    title: typeof doc.title === "string" ? doc.title : "Untitled notebook",
    blocks,
  };
  if (stored > NOTEBOOK_SCHEMA_VERSION) return { notebook: nb, from: stored, changed: shapeFixed };
  if (stored < 2) nb = v1to2(nb);
  return { notebook: nb, from: stored, changed: shapeFixed || stored !== NOTEBOOK_SCHEMA_VERSION };
}
