import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { datasetsFromFrames, type SourceFrame } from "../lib/datasets";
import { chartBlocksFor } from "../lib/turn-to-block";
import { resolveChart, type ResolvedChart } from "../lib/notebook";
import type { StoredNotebookBlock, StoredNotebookBlockChart, StoredNotebookBlockQuery } from "../lib/storage";

const here = path.dirname(fileURLToPath(import.meta.url));

/** Every frame of a captured `/chat` SSE response, in order. */
export function readSse(name: string): { event: string; data: Record<string, unknown> }[] {
  const raw = readFileSync(path.join(here, "fixtures", `${name}.sse`), "utf8");
  const out: { event: string; data: Record<string, unknown> }[] = [];
  let event = "";
  for (const line of raw.split("\n")) {
    if (line.startsWith("event: ")) event = line.slice(7).trim();
    else if (line.startsWith("data: ")) out.push({ event, data: JSON.parse(line.slice(6)) });
  }
  return out;
}

/** source_data frames with their tool_result coverage attached, as the
 * chat reducer stores them. */
export function sourceFrames(name: string): SourceFrame[] {
  const frames: SourceFrame[] = [];
  for (const { event, data } of readSse(name)) {
    if (event === "source_data") {
      frames.push({
        source: String(data.source),
        tableId: String(data.table_id),
        title: String(data.title),
        url: String(data.url),
        request: data.request as Record<string, unknown>,
        rows: data.rows as Record<string, unknown>[],
      });
    } else if (event === "tool_result" && data.coverage) {
      const last = [...frames].reverse().find((f) => !f.coverage);
      if (last) last.coverage = data.coverage as Record<string, unknown>;
    }
  }
  return frames;
}

export function answerText(name: string): string {
  return readSse(name)
    .filter((f) => f.event === "message_delta")
    .map((f) => String(f.data.delta))
    .join("");
}

/** The question the fixture answers, as the turn record stored it. */
export function questionOf(name: string): string {
  const rec = readSse(name).find((f) => f.event === "turn_record");
  const q = (rec?.data.record as { question?: string } | undefined)?.question;
  return q ?? name;
}

/** The notebook a fixture answer lands as: its question block and auto charts. */
export function landed(name: string): { blocks: StoredNotebookBlock[]; charts: ResolvedChart[] } {
  const datasets = datasetsFromFrames(sourceFrames(name), []);
  const q: StoredNotebookBlockQuery = {
    type: "query",
    id: "q",
    question: questionOf(name),
    conversationId: "c",
    state: "done",
    result: { assistantText: answerText(name), sql: "", rows: datasets.at(-1)?.rows ?? [], packageIds: [], datasets },
  };
  const blocks: StoredNotebookBlock[] = [q, ...chartBlocksFor(q)];
  const charts = blocks
    .filter((b): b is StoredNotebookBlockChart => b.type === "chart")
    .map((b) => resolveChart(b, blocks))
    .filter((c): c is ResolvedChart => c !== null);
  return { blocks, charts };
}
