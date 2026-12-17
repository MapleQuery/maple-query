import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { SourceFrame } from "../lib/datasets";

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
