"use client";

import * as React from "react";
import { Plus, RotateCcw, X } from "lucide-react";
import type { ChartOverrides, SortOrder } from "@/lib/chart";
import {
  NUMBER_FORMATS,
  UNIT_LABEL,
  aggregateOverrides,
  annotationOverrides,
  compactOverrides,
  editorOptions,
  filterOverrides,
  seriesOverrides,
  typeOverrides,
  valueOverrides,
  type EditorAggregate,
} from "@/lib/chart-editor";
import type { NumberFormat } from "@/lib/number-format";
import { notebookTables, type ResolvedChart } from "@/lib/notebook";
import type { StoredNotebookBlock, StoredNotebookBlockChart } from "@/lib/storage";
import { cn, truncate } from "@/lib/utils";

const SORTS: { value: SortOrder; label: string }[] = [
  { value: "desc", label: "Largest first" },
  { value: "asc", label: "Smallest first" },
  { value: "alpha", label: "A to Z" },
  { value: "source", label: "As in the table" },
];

const FIELD = "w-full border border-hairline bg-white px-2 py-1.5 text-sm text-ink focus:border-navy focus:outline-none disabled:opacity-50";
const LABEL = "label-caps mb-1 block text-[10px] text-muted";
const BUTTON =
  "inline-flex h-8 items-center gap-1.5 border border-hairline bg-white px-2.5 font-mono text-[11px] uppercase tracking-[0.08em] text-ink transition-colors hover:border-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy disabled:cursor-not-allowed disabled:opacity-40";

/**
 * One editor for every chart, made by hand or automatically.
 *
 * Inline under the chart on a wide screen, a bottom sheet on a phone.
 * Every control writes the block's overrides through `onChange`, so the
 * chart above redraws as you go, ⌘Z undoes any step, and the edit is
 * saved with the notebook and carried into every export. The source line
 * and coverage note are not here: they come from the data and cannot be
 * edited away.
 */
export function ChartEditor({
  chart,
  block,
  blocks,
  onChange,
  onChangeSource,
  onClose,
}: {
  chart: ResolvedChart;
  block: StoredNotebookBlockChart;
  blocks: StoredNotebookBlock[];
  onChange: (overrides: ChartOverrides, opts?: { coalesce?: string }) => void;
  onChangeSource: (sourceBlockId: string, datasetId?: string) => void;
  onClose: () => void;
}) {
  const o = React.useMemo(() => block.overrides ?? {}, [block.overrides]);
  const opts = React.useMemo(() => editorOptions(chart, o), [chart, o]);
  const tables = React.useMemo(() => notebookTables(blocks), [blocks]);
  const { model } = chart;
  const panelRef = React.useRef<HTMLDivElement>(null);
  const write = (next: ChartOverrides, coalesce?: string) => onChange(compactOverrides(next), coalesce ? { coalesce } : undefined);
  const set = (patch: Partial<ChartOverrides>, coalesce?: string) => write({ ...o, ...patch }, coalesce);

  React.useEffect(() => {
    panelRef.current?.querySelector<HTMLElement>("button, select, input")?.focus({ preventScroll: true });
  }, []);

  const tableKey = `${block.sourceBlockId}|${block.datasetId ?? chart.dataset.id}`;
  const fieldLabel = (f: { label: string; unit: keyof typeof UNIT_LABEL }) => `${f.label} (${UNIT_LABEL[f.unit]})`;
  const lineOrStack = opts.type === "line" || opts.type === "stacked";
  const groupKeys = opts.groups.map((g) => g.key);
  const included = opts.groups.filter((g) => g.included).map((g) => g.key);
  const notes = o.annotations ?? [];

  return (
    <>
      {/* Phone: the sheet sits over the page; tapping outside closes it. */}
      <div className="fixed inset-0 z-40 bg-ink/20 sm:hidden" aria-hidden onClick={onClose} />
      <div
        ref={panelRef}
        role="region"
        aria-label="Edit chart"
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.stopPropagation();
            onClose();
          }
        }}
        className={cn(
          "border border-ink bg-white text-sm",
          "max-sm:fixed max-sm:inset-x-0 max-sm:bottom-0 max-sm:z-50 max-sm:max-h-[68vh] max-sm:overflow-y-auto max-sm:border-x-0 max-sm:border-b-0 max-sm:pb-[env(safe-area-inset-bottom)]",
        )}
      >
        <div className="sticky top-0 z-10 flex items-center justify-between gap-3 border-b border-hairline bg-white px-4 py-2.5">
          <span className="label-caps text-[10px] text-ink">Edit chart</span>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              className={BUTTON}
              disabled={Object.keys(o).length === 0}
              onClick={() => onChange({})}
              title="Back to the automatic chart"
            >
              <RotateCcw className="h-3.5 w-3.5" /> Reset
            </button>
            <button type="button" className={cn(BUTTON, "border-ink bg-ink text-white hover:bg-ink/85")} onClick={onClose}>
              <X className="h-3.5 w-3.5" /> Done
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-x-8 gap-y-6 px-4 py-4 md:grid-cols-2">
          {/* ---- Form ---- */}
          <Section title="Chart">
            <div role="radiogroup" aria-label="Chart type" className="flex flex-wrap gap-1">
              {opts.types.map((t) => (
                <button
                  key={t.type}
                  type="button"
                  role="radio"
                  aria-checked={opts.type === t.type}
                  disabled={!t.enabled}
                  title={t.reason ?? t.label}
                  onClick={() => write(typeOverrides(t.type, o))}
                  className={cn(BUTTON, opts.type === t.type && "border-ink bg-ink text-white hover:bg-ink")}
                >
                  {t.label}
                </button>
              ))}
            </div>
            {opts.types.some((t) => !t.enabled) && (
              <p className="mt-1.5 text-xs text-muted">{opts.types.filter((t) => !t.enabled).map((t) => `${t.label}: ${t.reason}`).join(" ")}</p>
            )}
          </Section>

          <Section title="Data">
            {tables.length > 1 && (
              <Field label="Table">
                <select
                  className={FIELD}
                  value={tableKey}
                  onChange={(e) => {
                    const [id, ds] = e.target.value.split("|");
                    onChangeSource(id, ds || undefined);
                  }}
                >
                  {!tables.some((t) => `${t.sourceBlockId}|${t.datasetId}` === tableKey) && (
                    <option value={tableKey}>{truncate(chart.dataset.title, 60)}</option>
                  )}
                  {tables.map((t) => (
                    <option key={`${t.sourceBlockId}|${t.datasetId}`} value={`${t.sourceBlockId}|${t.datasetId}`}>
                      {truncate(`${t.kind === "answer" ? "Answer table" : "Data"}: ${t.label}`, 70)}
                    </option>
                  ))}
                </select>
              </Field>
            )}
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label={opts.temporal ? "X axis" : "Categories"}>
                <select className={FIELD} value={opts.categoryColumn} onChange={(e) => set({ categoryColumn: e.target.value, include: undefined, exclude: undefined, highlight: undefined, annotations: undefined })}>
                  {!opts.categoryFields.some((f) => f.key === opts.categoryColumn) && <option value={opts.categoryColumn}>{model.categoryLabel}</option>}
                  {opts.categoryFields.map((f) => (
                    <option key={f.key} value={f.key}>
                      {f.label}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Combine rows">
                <select
                  className={FIELD}
                  value={opts.aggregate}
                  onChange={(e) => write(aggregateOverrides(e.target.value as EditorAggregate, o))}
                >
                  {opts.aggregates.map((a) => (
                    <option key={a.value} value={a.value} disabled={!a.enabled} title={a.reason}>
                      {a.label}
                      {!a.enabled ? " (not for these units)" : ""}
                    </option>
                  ))}
                </select>
              </Field>
            </div>
            {opts.aggregate !== "count" &&
              (lineOrStack || (opts.multiSeries && opts.series.length > 1) ? (
                <fieldset className="mt-3">
                  <legend className={LABEL}>{opts.type === "stacked" ? "Parts (stacked)" : "Series"}</legend>
                  <div className="max-h-40 space-y-1 overflow-y-auto border border-hairline p-2">
                    {opts.valueFields.map((f) => {
                      const on = opts.series.includes(f.column);
                      const sameUnit = opts.valueFields.find((v) => v.column === opts.series[0])?.unit === f.unit;
                      return (
                        <label key={f.column} className={cn("flex items-center gap-2 text-sm", !sameUnit && !on && "opacity-40")}>
                          <input
                            type="checkbox"
                            checked={on}
                            disabled={!sameUnit && !on}
                            onChange={() =>
                              write(seriesOverrides(on ? opts.series.filter((c) => c !== f.column) : [...opts.series, f.column], o))
                            }
                          />
                          {fieldLabel(f)}
                        </label>
                      );
                    })}
                  </div>
                </fieldset>
              ) : (
                <Field label="Value" className="mt-3">
                  <select className={FIELD} value={opts.valueColumn} onChange={(e) => write(valueOverrides(e.target.value, o))}>
                    {!opts.valueFields.some((f) => f.column === opts.valueColumn) && <option value={opts.valueColumn}>{model.valueLabel}</option>}
                    {opts.valueFields.map((f) => (
                      <option key={f.column} value={f.column}>
                        {fieldLabel(f)}
                      </option>
                    ))}
                  </select>
                  {opts.multiSeries && (
                    <button
                      type="button"
                      className="mt-1 text-xs text-navy underline-offset-2 hover:underline"
                      onClick={() => {
                        const unit = opts.valueFields.find((v) => v.column === opts.valueColumn)?.unit;
                        const next = opts.valueFields.find((v) => v.unit === unit && v.column !== opts.valueColumn);
                        if (next) write(seriesOverrides([opts.valueColumn, next.column], o));
                      }}
                    >
                      Compare with another number
                    </button>
                  )}
                </Field>
              ))}
          </Section>

          <Section title="Filter and order">
            {opts.temporal ? (
              <div className="grid grid-cols-2 gap-3">
                <Field label="From">
                  <select className={FIELD} value={o.periodFrom ?? ""} onChange={(e) => set({ periodFrom: e.target.value || undefined })}>
                    <option value="">Earliest</option>
                    {opts.periods.map((p) => (
                      <option key={p} value={p}>
                        {p}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label="To">
                  <select className={FIELD} value={o.periodTo ?? ""} onChange={(e) => set({ periodTo: e.target.value || undefined })}>
                    <option value="">Latest</option>
                    {opts.periods.map((p) => (
                      <option key={p} value={p}>
                        {p}
                      </option>
                    ))}
                  </select>
                </Field>
              </div>
            ) : (
              <fieldset>
                <legend className={cn(LABEL, "flex w-full items-center justify-between")}>
                  <span>
                    Include · {included.length} of {groupKeys.length}
                  </span>
                  <span className="flex gap-2 normal-case tracking-normal">
                    <button type="button" className="text-navy hover:underline" onClick={() => write(filterOverrides(groupKeys, groupKeys, o))}>
                      All
                    </button>
                    <button type="button" className="text-navy hover:underline" onClick={() => write(filterOverrides(groupKeys.slice(0, 1), groupKeys, o))}>
                      None
                    </button>
                  </span>
                </legend>
                <div className="max-h-44 space-y-1 overflow-y-auto border border-hairline p-2">
                  {opts.groups.map((g) => (
                    <label key={g.key} className="flex min-w-0 items-center gap-2 text-sm">
                      <input
                        type="checkbox"
                        checked={g.included}
                        onChange={() => {
                          const next = g.included ? included.filter((k) => k !== g.key) : [...included, g.key];
                          if (next.length > 0) write(filterOverrides(next, groupKeys, o));
                        }}
                      />
                      <span className="truncate">{g.label}</span>
                    </label>
                  ))}
                </div>
              </fieldset>
            )}
            <div className="mt-3 grid grid-cols-2 gap-3">
              <Field label="Sort">
                <select
                  className={FIELD}
                  value={model.sort}
                  disabled={opts.temporal && opts.type !== "bar" && opts.type !== "column"}
                  onChange={(e) => set({ sort: e.target.value as SortOrder })}
                >
                  {SORTS.map((s) => (
                    <option key={s.value} value={s.value}>
                      {s.label}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Show">
                <select className={FIELD} value={String(model.topN)} onChange={(e) => set({ topN: Number(e.target.value) })}>
                  <option value="0">All {model.totalGroups}</option>
                  {[5, 10, 15, 20, 25]
                    .filter((n) => n < model.totalGroups)
                    .map((n) => (
                      <option key={n} value={n}>
                        {opts.temporal ? `Latest ${n}` : `Top ${n}`}
                      </option>
                    ))}
                </select>
              </Field>
            </div>
          </Section>

          <Section title="Text and labels">
            <TextField label="Title" value={o.title ?? ""} placeholder={chart.title} onCommit={(v) => set({ title: v || undefined }, "editor-title")} />
            <TextField
              label="Subtitle"
              value={o.subtitle ?? ""}
              placeholder={chart.subtitle || "None"}
              onCommit={(v) => set({ subtitle: v || undefined }, "editor-subtitle")}
            />
            {model.type !== "table" && (
              <div className="grid gap-3 sm:grid-cols-2">
                <TextField
                  label="Value axis"
                  value={o.axisLabel ?? model.axisLabel}
                  placeholder="None"
                  onCommit={(v) => set({ axisLabel: v }, "editor-axis")}
                />
                <TextField
                  label="Category axis"
                  value={o.categoryAxisLabel ?? ""}
                  placeholder="None"
                  onCommit={(v) => set({ categoryAxisLabel: v || undefined }, "editor-caxis")}
                />
              </div>
            )}
            <div className="mt-3 grid grid-cols-2 gap-3">
              <Field label="Numbers">
                <select className={FIELD} value={model.numberFormat} onChange={(e) => set({ numberFormat: e.target.value as NumberFormat })}>
                  {NUMBER_FORMATS.map((f) => (
                    <option key={f.value} value={f.value}>
                      {f.label}
                    </option>
                  ))}
                </select>
              </Field>
              {model.allSeries.length > 1 && model.type !== "table" ? (
                <Field label="Legend">
                  <select
                    className={FIELD}
                    value={model.showLegend ? model.legendPosition : "off"}
                    onChange={(e) =>
                      e.target.value === "off"
                        ? set({ showLegend: false })
                        : set({ showLegend: true, legendPosition: e.target.value as "top" | "bottom" })
                    }
                  >
                    <option value="top">Top</option>
                    <option value="bottom">Bottom</option>
                    <option value="off">Off</option>
                  </select>
                </Field>
              ) : (
                <span />
              )}
            </div>
            {model.type !== "table" && (
              <label className="mt-3 flex items-center gap-2 text-sm">
                <input type="checkbox" checked={model.showValues} onChange={() => set({ showValues: !model.showValues })} />
                Value labels on the marks
              </label>
            )}
          </Section>

          {model.type !== "table" && (
            <Section title="Emphasis" className="md:col-span-2">
              <div className="grid gap-3 md:grid-cols-2">
                <Field label="Highlight in red">
                  <select
                    className={FIELD}
                    value={o.highlight ?? ""}
                    disabled={model.series.length > 1 && model.type !== "line"}
                    title={model.series.length > 1 && model.type !== "line" ? "Highlighting works on a single series" : undefined}
                    onChange={(e) => set({ highlight: e.target.value || undefined })}
                  >
                    <option value="">None</option>
                    {model.categories.map((c) => (
                      <option key={c.key} value={c.key}>
                        {c.label}
                      </option>
                    ))}
                  </select>
                </Field>
                <div>
                  <span className={LABEL}>Notes on the chart</span>
                  <div className="space-y-2">
                    {notes.map((n, i) => (
                      <div key={`${i}:${n.category}`} className="flex min-w-0 gap-1.5">
                        <select
                          aria-label={`Note ${i + 1}: where`}
                          className={cn(FIELD, "w-2/5")}
                          value={n.category}
                          onChange={(e) => write(annotationOverrides(notes.map((x, j) => (j === i ? { ...x, category: e.target.value } : x)), o))}
                        >
                          {model.categories.map((c) => (
                            <option key={c.key} value={c.key}>
                              {truncate(c.label, 28)}
                            </option>
                          ))}
                        </select>
                        <input
                          aria-label={`Note ${i + 1}: text`}
                          className={FIELD}
                          defaultValue={n.text}
                          maxLength={80}
                          onBlur={(e) => {
                            if (e.target.value !== n.text) {
                              write(annotationOverrides(notes.map((x, j) => (j === i ? { ...x, text: e.target.value } : x)), o), `editor-note-${i}`);
                            }
                          }}
                          onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
                        />
                        <button
                          type="button"
                          aria-label={`Remove note ${i + 1}`}
                          className={cn(BUTTON, "px-2")}
                          onClick={() => write(annotationOverrides(notes.filter((_, j) => j !== i), o))}
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    ))}
                    <NewNote
                      categories={model.categories}
                      onAdd={(category, text) => write(annotationOverrides([...notes, { category, text }], o))}
                    />
                  </div>
                </div>
              </div>
            </Section>
          )}
        </div>
        <p className="border-t border-hairline px-4 py-2 text-xs text-muted">
          The source line and coverage note come from the data and stay with the chart in every export.
        </p>
      </div>
    </>
  );
}

function Section({ title, className, children }: { title: string; className?: string; children: React.ReactNode }) {
  return (
    <section className={cn("min-w-0", className)}>
      <h3 className="rule-double mb-3 label-caps text-[10px] text-ink">{title}</h3>
      {children}
    </section>
  );
}

function Field({ label, className, children }: { label: string; className?: string; children: React.ReactNode }) {
  return (
    <label className={cn("block", className)}>
      <span className={LABEL}>{label}</span>
      {children}
    </label>
  );
}

/** A text box that writes on blur or Enter, so typing a title is one undo step. */
function TextField({
  label,
  value,
  placeholder,
  onCommit,
}: {
  label: string;
  value: string;
  placeholder: string;
  onCommit: (v: string) => void;
}) {
  return (
    <Field label={label} className="mb-3">
      <input
        key={value}
        className={FIELD}
        defaultValue={value}
        placeholder={placeholder}
        onBlur={(e) => {
          const v = e.target.value.trim();
          if (v !== value) onCommit(v);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") (e.target as HTMLInputElement).blur();
        }}
      />
    </Field>
  );
}

function NewNote({
  categories,
  onAdd,
}: {
  categories: { key: string; label: string }[];
  onAdd: (category: string, text: string) => void;
}) {
  const [category, setCategory] = React.useState(categories[0]?.key ?? "");
  const [text, setText] = React.useState("");
  const add = () => {
    if (!category || !text.trim()) return;
    onAdd(category, text);
    setText("");
  };
  return (
    <div className="flex min-w-0 gap-1.5">
      <select aria-label="New note: where" className={cn(FIELD, "w-2/5")} value={category} onChange={(e) => setCategory(e.target.value)}>
        {categories.map((c) => (
          <option key={c.key} value={c.key}>
            {truncate(c.label, 28)}
          </option>
        ))}
      </select>
      <input
        aria-label="New note: text"
        className={FIELD}
        value={text}
        maxLength={80}
        placeholder="Short note"
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => e.key === "Enter" && add()}
      />
      <button type="button" aria-label="Add note" className={cn(BUTTON, "px-2")} disabled={!text.trim()} onClick={add}>
        <Plus className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}
