"use client";

import * as React from "react";
import {
  AlertTriangle,
  BarChart3,
  BarChartHorizontal,
  ChevronDown,
  Download,
  Hash,
  Plus,
  Layers,
  LineChart,
  ListOrdered,
  RotateCcw,
  Table2,
} from "lucide-react";
import {
  COUNT_COLUMN,
  MAX_SERIES,
  availableTypes,
  categoryOptions,
  renderChartSvg,
  valueOptions,
  type Aggregate,
  type ChartOverrides,
  type ChartSize,
  type ChartType,
  type SortOrder,
} from "@/lib/chart";
import { formatExact, formatValue } from "@/lib/number-format";
import { profileFields } from "@/lib/fields";
import { chartSource, chartableSources, resolveChart, type ResolvedChart } from "@/lib/notebook";
import { truncate } from "@/lib/utils";
import { cn } from "@/lib/utils";
import type { StoredNotebookBlock, StoredNotebookBlockChart } from "@/lib/storage";
import { useToast } from "@/components/ui/toast";
import { downloadChart } from "./download";

export interface ChartBlockProps {
  block: StoredNotebookBlockChart;
  /** Every block in the notebook — the chart resolves its source from
   * these on each render, so it never shows numbers its source no
   * longer has. */
  blocks: StoredNotebookBlock[];
  onChangeSource: (sourceBlockId: string, datasetId?: string) => void;
  onChangeOverrides: (overrides: ChartOverrides, opts?: { coalesce?: string }) => void;
}

/**
 * A chart of a query block's data, as a block in its own right.
 *
 * It draws itself without being asked (`resolveChart` infers the form
 * from the rows) and every control writes an *override* — one click, one
 * visible change, undoable with ⌘Z from the notebook. The title and
 * subtitle are edited in place. The controls sit in one row that fades
 * in on hover or keyboard focus, so a finished notebook reads as a
 * document rather than a dashboard of knobs.
 */
export function ChartBlock({ block, blocks, onChangeSource, onChangeOverrides }: ChartBlockProps) {
  const toast = useToast();
  const chart = React.useMemo(() => resolveChart(block, blocks), [block, blocks]);
  const source = chartSource(blocks, block.sourceBlockId);
  const sources = React.useMemo(() => chartableSources(blocks), [blocks]);
  const [ref, width] = useWidth<HTMLDivElement>();
  const [addingSubtitle, setAddingSubtitle] = React.useState(false);

  const sourceIndex = blocks.findIndex((b) => b.id === block.sourceBlockId);
  const selfIndex = blocks.findIndex((b) => b.id === block.id);

  if (!source || !chart) {
    const rowsPresent = (source?.result?.rows?.length ?? 0) > 0;
    return (
      <Empty
        message={
          !source
            ? "The question this chart drew from was removed."
            : !rowsPresent
              ? sourceIndex > selfIndex
                ? "This chart sits above the question it draws from. Move it below, or run that question."
                : "That question has no data yet. Run it and the chart draws itself."
              : "Nothing here to chart: it needs at least two groups (years, departments, recipients) to compare."
        }
        options={sources.map((b, i) => ({
          id: b.id,
          label: truncate(b.question.trim() || `Question ${i + 1}`, 60),
        }))}
        onPick={(id) => onChangeSource(id)}
      />
    );
  }

  const o = block.overrides ?? {};
  const set = (patch: Partial<ChartOverrides>, coalesce?: string) =>
    onChangeOverrides({ ...o, ...patch }, coalesce ? { coalesce } : undefined);

  const svg = renderChartSvg(
    // On screen the interactive chips are the legend.
    { ...chart.model, showLegend: false },
    { width: Math.max(300, Math.round(width || 720)) },
  );

  const download = async (format: "png" | "svg" | "csv") => {
    const ok = await downloadChart(chart, format);
    toast.show(ok ? `Downloaded ${format.toUpperCase()}` : "Could not draw that chart", ok ? "success" : "error");
  };

  return (
    <figure className="relative space-y-3" aria-label={chart.title}>
      <Toolbar
        chart={chart}
        block={block}
        set={set}
        reset={() => onChangeOverrides({})}
        onDownload={download}
        onAddSubtitle={chart.subtitle ? undefined : () => setAddingSubtitle(true)}
      />

      <header className="space-y-0.5 [@media(hover:hover)]:!mt-0">
        <InlineText
          key={`t:${o.title ?? ""}`}
          value={o.title ?? ""}
          placeholder={chart.title}
          ariaLabel="Chart title"
          onCommit={(title) => set({ title: title || undefined })}
          className="font-sans text-xl font-semibold leading-snug tracking-tight text-ink md:text-[22px]"
        />
        {/* No subtitle, no empty line: "Subtitle" in the toolbar adds one. */}
        {(chart.subtitle || addingSubtitle) && (
          <InlineText
            key={`s:${o.subtitle ?? ""}`}
            value={o.subtitle ?? ""}
            placeholder={chart.subtitle || "Subtitle"}
            dimPlaceholder={!chart.subtitle}
            autoFocus={addingSubtitle && !chart.subtitle}
            ariaLabel="Chart subtitle"
            onCommit={(subtitle) => {
              setAddingSubtitle(false);
              set({ subtitle: subtitle || undefined });
            }}
            className="text-sm text-muted"
          />
        )}
      </header>

      {chart.model.allSeries.length > 1 && (
        <SeriesChips chart={chart} hidden={o.hiddenSeries ?? []} onChange={(hiddenSeries) => set({ hiddenSeries })} />
      )}

      <div ref={ref}>
        {chart.model.type === "table" ? (
          <ChartTable chart={chart} />
        ) : (
          // Our own renderer builds this markup and XML-escapes every
          // value that comes from the data; nothing here is raw input.
          <div className="[&>svg]:block [&>svg]:h-auto [&>svg]:w-full" dangerouslySetInnerHTML={{ __html: svg }} />
        )}
      </div>

      <figcaption className="space-y-1 border-t border-hairline pt-2 text-xs leading-relaxed text-muted">
        {chart.notes.map((n) => (
          <p key={n}>{n}</p>
        ))}
        <p>
          {chart.dataset.url ? (
            <a
              href={chart.dataset.url}
              target="_blank"
              rel="noopener noreferrer"
              className="underline decoration-hairline underline-offset-2 hover:text-ink hover:decoration-ink"
            >
              {chart.source}
            </a>
          ) : (
            chart.source
          )}
        </p>
      </figcaption>

      <DataLine chart={chart} block={block} blocks={blocks} set={set} onChangeSource={onChangeSource} />
    </figure>
  );
}

// ---------------------------------------------------------------------------
// Toolbar
// ---------------------------------------------------------------------------

const TYPE_META: Record<ChartType, { label: string; icon: React.ComponentType<{ className?: string }> }> = {
  bar: { label: "Bar", icon: BarChart3 },
  line: { label: "Line", icon: LineChart },
  stacked: { label: "Stacked", icon: Layers },
  table: { label: "Table", icon: Table2 },
};

const SORT_LABEL: Record<SortOrder, string> = {
  desc: "Largest first",
  asc: "Smallest first",
  alpha: "A to Z",
  source: "As returned",
};

function Toolbar({
  chart,
  block,
  set,
  reset,
  onDownload,
  onAddSubtitle,
}: {
  chart: ResolvedChart;
  block: StoredNotebookBlockChart;
  set: (patch: Partial<ChartOverrides>) => void;
  reset: () => void;
  onDownload: (format: "png" | "svg" | "csv") => void;
  onAddSubtitle?: () => void;
}) {
  const { model } = chart;
  const types = availableTypes(chart.dataset.rows, chart.spec, chart.ctx);
  const o = block.overrides ?? {};
  const touched = Object.keys(o).length > 0;
  const canSort = !model.temporal && model.type !== "line";
  const canTop = !model.temporal && model.totalGroups > 5;
  const BarIcon = model.orientation === "horizontal" ? BarChartHorizontal : BarChart3;

  return (
    <div
      role="toolbar"
      aria-label="Chart controls"
      // Pointer: floats in the space above the chart on hover/focus, so
      // it takes no room in the document and nothing jumps. Touch: in
      // the flow, absent until the chart is tapped.
      className="flex flex-wrap items-center gap-1.5 transition-opacity [@media(hover:hover)]:pointer-events-none [@media(hover:hover)]:absolute [@media(hover:hover)]:-top-10 [@media(hover:hover)]:left-0 [@media(hover:hover)]:right-40 [@media(hover:hover)]:z-20 [@media(hover:hover)]:flex-nowrap [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-focus-within:pointer-events-auto [@media(hover:hover)]:group-focus-within:opacity-100 [@media(hover:hover)]:group-hover:pointer-events-auto [@media(hover:hover)]:group-hover:opacity-100 [@media(hover:none)]:hidden [@media(hover:none)]:group-focus-within:flex [@media(hover:none)]:group-[.is-active]:flex"
    >
      <Segmented label="Chart type">
        {types.map((t) => {
          const Icon = t === "bar" ? BarIcon : TYPE_META[t].icon;
          return (
            <SegButton key={t} active={model.type === t} onClick={() => set({ type: t })} title={TYPE_META[t].label}>
              <Icon className="h-3.5 w-3.5" />
              <span className="sr-only">{TYPE_META[t].label}</span>
            </SegButton>
          );
        })}
      </Segmented>

      {canSort && (
        <Menu
          label={SORT_LABEL[model.sort]}
          icon={<ListOrdered className="h-3.5 w-3.5" />}
          title="Sort"
          items={(Object.keys(SORT_LABEL) as SortOrder[]).map((k) => ({
            label: SORT_LABEL[k],
            active: model.sort === k,
            onSelect: () => set({ sort: k }),
          }))}
        />
      )}

      {canTop && (
        <Segmented label="Groups shown">
          {[5, 10, 0]
            .filter((n) => n === 0 || n < model.totalGroups)
            .map((n) => (
              <SegButton
                key={n}
                active={model.topN === n || (n === 0 && model.topN === 0)}
                onClick={() => set({ topN: n })}
                title={n === 0 ? `Show all ${model.totalGroups}` : `Show top ${n}`}
              >
                {n === 0 ? "All" : `Top ${n}`}
              </SegButton>
            ))}
        </Segmented>
      )}

      {model.type !== "table" && (
        <Segmented label="Labels">
          <SegButton active={model.showValues} onClick={() => set({ showValues: !model.showValues })} title="Value labels">
            <Hash className="h-3.5 w-3.5" />
            <span className="sr-only">Values</span>
          </SegButton>
          {model.allSeries.length > 1 && (
            <SegButton
              active={model.showLegend}
              onClick={() => set({ showLegend: !model.showLegend })}
              title="Legend in downloads and documents"
            >
              Legend
            </SegButton>
          )}
        </Segmented>
      )}

      {model.type !== "table" && (
        <Segmented label="Chart size">
          {(["s", "m", "l"] as ChartSize[]).map((s) => (
            <SegButton key={s} active={model.size === s} onClick={() => set({ size: s })} title={{ s: "Small", m: "Medium", l: "Large" }[s]}>
              {s.toUpperCase()}
            </SegButton>
          ))}
        </Segmented>
      )}

      <div className="flex items-center gap-1.5 [@media(hover:none)]:ml-auto">
        {onAddSubtitle && (
          <button type="button" onClick={onAddSubtitle} className={GHOST} title="Add a subtitle">
            <Plus className="h-3.5 w-3.5" />
            <span className="sr-only">Subtitle</span>
          </button>
        )}
        {touched && (
          <button type="button" onClick={reset} className={GHOST} title="Back to the automatic chart">
            <RotateCcw className="h-3.5 w-3.5" />
            <span className="sr-only">Reset</span>
          </button>
        )}
        <Menu
          label="Download"
          icon={<Download className="h-3.5 w-3.5" />}
          title="Download this chart"
          align="right"
          items={[
            ...(model.type !== "table"
              ? [
                  { label: "PNG image", hint: "for slides and documents", onSelect: () => onDownload("png") },
                  { label: "SVG image", hint: "scales to any size", onSelect: () => onDownload("svg") },
                ]
              : []),
            { label: "CSV data", hint: "the numbers drawn", onSelect: () => onDownload("csv") },
          ]}
        />
      </div>
    </div>
  );
}

/** "Show [Contract value] by [Department] from [dataset]" and the axis caption. */
function DataLine({
  chart,
  block,
  blocks,
  set,
  onChangeSource,
}: {
  chart: ResolvedChart;
  block: StoredNotebookBlockChart;
  blocks: StoredNotebookBlock[];
  set: (patch: Partial<ChartOverrides>, coalesce?: string) => void;
  onChangeSource: (sourceBlockId: string, datasetId?: string) => void;
}) {
  const { model, spec, dataset } = chart;
  const fields = React.useMemo(() => profileFields(dataset.rows), [dataset.rows]);
  const groupings = React.useMemo(() => categoryOptions(dataset.rows, fields, chart.ctx), [dataset.rows, fields, chart.ctx]);
  const measures = React.useMemo(() => {
    const out: { value: string; label: string }[] = [];
    if (spec.seriesColumns.length > 1) out.push({ value: "multi|", label: `All ${spec.seriesColumns.length} series` });
    for (const m of valueOptions(fields, chart.ctx)) {
      if (m.column === COUNT_COLUMN) {
        out.push({ value: `count|${COUNT_COLUMN}`, label: m.label });
      } else if (!model.combined || /^total\b/i.test(m.label)) {
        out.push({ value: `sum|${m.column}`, label: m.label });
      } else {
        out.push({ value: `sum|${m.column}`, label: `Total ${m.label.toLowerCase()}` });
        out.push({ value: `avg|${m.column}`, label: `Average ${m.label.toLowerCase()}` });
      }
    }
    return out;
  }, [fields, chart.ctx, model.combined, spec.seriesColumns.length]);
  const current =
    spec.seriesColumns.length > 1
      ? "multi|"
      : `${spec.valueColumn === COUNT_COLUMN ? "count" : model.combined ? spec.aggregate : "sum"}|${spec.valueColumn}`;

  const datasets = React.useMemo(() => {
    const out: { key: string; label: string }[] = [];
    blocks.forEach((b, i) => {
      if (b.type !== "query" || !b.result) return;
      const q = truncate(b.question.trim() || `Question ${i + 1}`, 48);
      const sets = b.result.datasets ?? [];
      if (sets.length === 0 && (b.result.rows?.length ?? 0) > 0) out.push({ key: `${b.id}|`, label: q });
      for (const d of sets) {
        out.push({ key: `${b.id}|${d.id}`, label: `${q} — ${truncate(d.label || d.title, 48)}` });
      }
    });
    return out;
  }, [blocks]);
  const currentKey = `${block.sourceBlockId}|${block.datasetId ?? (dataset.id === "rows" ? "" : dataset.id)}`;
  const axisApplies = model.type !== "table" && (model.orientation === "vertical" || model.type === "line");

  return (
    // Below the chart, so showing it on hover pushes nothing the reader
    // is looking at; on touch screens it is always there.
    <div className="hidden flex-wrap items-center gap-x-2 gap-y-1.5 text-xs text-muted group-focus-within:flex group-[.is-active]:flex [@media(hover:hover)]:group-hover:flex">
      <label className="inline-flex items-center gap-1">
        Show
        <select
          value={current}
          onChange={(e) => {
            const [aggregate, valueColumn] = e.target.value.split("|");
            if (aggregate === "multi") set({ valueColumn: undefined, aggregate: undefined, type: undefined });
            else set({ valueColumn, aggregate: aggregate as Aggregate });
          }}
          className={SELECT}
        >
          {measures.map((m) => (
            <option key={m.value} value={m.value}>
              {m.label}
            </option>
          ))}
        </select>
      </label>
      <label className="inline-flex items-center gap-1">
        by
        <select value={spec.categoryColumn} onChange={(e) => set({ categoryColumn: e.target.value })} className={SELECT}>
          {!groupings.some((g) => g.key === spec.categoryColumn) && (
            <option value={spec.categoryColumn}>{model.categoryLabel}</option>
          )}
          {groupings.filter((g) => g.suggested).map((g) => (
            <option key={g.key} value={g.key}>
              {g.label}
            </option>
          ))}
          {groupings.some((g) => !g.suggested) && (
            <optgroup label="Other columns">
              {groupings.filter((g) => !g.suggested).map((g) => (
                <option key={g.key} value={g.key}>
                  {g.label}
                </option>
              ))}
            </optgroup>
          )}
        </select>
      </label>
      {datasets.length > 1 && (
        <label className="inline-flex min-w-0 items-center gap-1">
          from
          <select
            value={currentKey}
            onChange={(e) => {
              const [id, ds] = e.target.value.split("|");
              onChangeSource(id, ds || undefined);
            }}
            className={cn(SELECT, "max-w-[280px]")}
          >
            {!datasets.some((d) => d.key === currentKey) && <option value={currentKey}>{dataset.title}</option>}
            {datasets.map((d) => (
              <option key={d.key} value={d.key}>
                {d.label}
              </option>
            ))}
          </select>
        </label>
      )}
      {axisApplies && (
        <label className="inline-flex items-center gap-1">
          Axis label
          <input
            key={model.axisLabel}
            defaultValue={model.axisLabel}
            onBlur={(e) => {
              if (e.target.value !== model.axisLabel) set({ axisLabel: e.target.value });
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") (e.target as HTMLInputElement).blur();
            }}
            className={cn(SELECT, "w-40")}
            aria-label="Value axis label"
          />
        </label>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Pieces
// ---------------------------------------------------------------------------

/**
 * Text edited where it is shown. An empty value means "use the
 * automatic one", which stays visible as the placeholder so the reader
 * always sees what the chart will be called.
 */
function InlineText({
  value,
  placeholder,
  onCommit,
  className,
  ariaLabel,
  dimPlaceholder,
  autoFocus,
}: {
  value: string;
  placeholder: string;
  onCommit: (v: string) => void;
  className?: string;
  ariaLabel: string;
  dimPlaceholder?: boolean;
  autoFocus?: boolean;
}) {
  // Reset from outside (undo, reset) by remounting: callers key this
  // on `value`.
  const [draft, setDraft] = React.useState(value);
  const commit = () => {
    const v = draft.trim();
    if (v !== value) onCommit(v === placeholder ? "" : v);
  };
  return (
    <textarea
      value={draft}
      rows={1}
      autoFocus={autoFocus}
      placeholder={placeholder}
      aria-label={ariaLabel}
      onChange={(e) => setDraft(e.target.value.replace(/\n/g, " "))}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          (e.target as HTMLTextAreaElement).blur();
        }
        if (e.key === "Escape") {
          setDraft(value);
          requestAnimationFrame(() => (e.target as HTMLTextAreaElement).blur());
        }
      }}
      className={cn(
        // Grows to its text (wraps on a phone instead of clipping).
        "-mx-1 block w-[calc(100%+0.5rem)] resize-none overflow-hidden [field-sizing:content] border border-transparent bg-transparent px-1 py-0.5 hover:border-hairline focus:border-navy focus:outline-none",
        // An empty optional field says so only when you reach for it:
        // a finished notebook shows no "Add a subtitle" prompts.
        dimPlaceholder
          ? "placeholder:text-muted/60"
          : "placeholder:text-inherit placeholder:opacity-100",
        className,
      )}
    />
  );
}

/** The legend on screen, and the filter: click a series to hide it. Its
 * colour never moves to another series. */
function SeriesChips({
  chart,
  hidden,
  onChange,
}: {
  chart: ResolvedChart;
  hidden: string[];
  onChange: (hidden: string[]) => void;
}) {
  const all = chart.model.allSeries;
  const visible = all.filter((s) => !s.hidden).length;
  return (
    <div role="group" aria-label="Series" className="flex flex-wrap gap-1.5">
      {all.slice(0, MAX_SERIES).map((s) => (
        <button
          key={s.key}
          type="button"
          aria-pressed={!s.hidden}
          disabled={!s.hidden && visible === 1}
          title={s.hidden ? `Show ${s.label}` : `Hide ${s.label}`}
          onClick={() => onChange(s.hidden ? hidden.filter((h) => h !== s.key) : [...hidden, s.key])}
          className={cn(
            "inline-flex max-w-[260px] items-center gap-1.5 border px-2.5 py-1 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy disabled:cursor-default",
            s.hidden ? "border-dashed border-hairline text-muted line-through" : "border-hairline bg-white text-ink hover:border-ink/30",
          )}
        >
          {/* Swatch colour comes from the chart theme, the one place
              series colours are defined. */}
          <span aria-hidden className="h-2.5 w-2.5 shrink-0 rounded-sm" style={{ background: s.hidden ? "transparent" : s.color, outline: s.hidden ? `1px solid ${s.color}` : undefined }} />
          <span className="truncate">{s.label}</span>
        </button>
      ))}
    </div>
  );
}

/** "Table" form: the grouped numbers, formatted, with flags marked. */
function ChartTable({ chart }: { chart: ResolvedChart }) {
  const { model } = chart;
  return (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse text-sm">
        <thead>
          <tr className="border-b border-ink/70 text-left text-xs text-muted">
            <th className="py-1.5 pr-4 font-medium">{model.categoryLabel}</th>
            {model.series.map((s) => (
              <th key={s.key} className="py-1.5 pl-4 text-right font-medium">
                {s.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {model.categories.map((c, i) => (
            <tr key={c.key} className="border-b border-hairline last:border-0">
              <td className="py-1.5 pr-4 text-body">
                {c.label}
                {c.flag && <span className="ml-1 text-muted" title={c.flag}>*</span>}
              </td>
              {model.series.map((s) => {
                const v = s.values[i];
                return (
                  <td key={s.key} className="py-1.5 pl-4 text-right tabular-nums text-ink" title={v === null ? undefined : formatExact(v, model.unit)}>
                    {v === null ? "—" : formatValue(v, model.unit)}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Empty({
  message,
  options,
  onPick,
}: {
  message: string;
  options: { id: string; label: string }[];
  onPick: (id: string) => void;
}) {
  return (
    <div className="flex flex-wrap items-start gap-2 border border-dashed border-hairline bg-surface-soft/40 px-4 py-5 text-sm text-muted">
      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber" />
      <span className="flex-1">{message}</span>
      {options.length > 0 && (
        <select
          defaultValue=""
          onChange={(e) => e.target.value && onPick(e.target.value)}
          aria-label="Chart another question"
          className={SELECT}
        >
          <option value="" disabled>
            Chart another question…
          </option>
          {options.map((o) => (
            <option key={o.id} value={o.id}>
              {o.label}
            </option>
          ))}
        </select>
      )}
    </div>
  );
}

function Segmented({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div role="group" aria-label={label} className="inline-flex shrink-0 border border-hairline bg-white p-0.5">
      {children}
    </div>
  );
}

function SegButton({
  active,
  onClick,
  title,
  children,
}: {
  active: boolean;
  onClick: () => void;
  title: string;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      title={title}
      aria-label={title}
      onClick={onClick}
      className={cn(
        "inline-flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap px-2 font-mono text-[11px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy",
        active ? "bg-ink text-white" : "text-muted hover:bg-surface-soft hover:text-ink",
      )}
    >
      {children}
    </button>
  );
}

function Menu({
  label,
  icon,
  title,
  items,
  align = "left",
}: {
  label: string;
  icon: React.ReactNode;
  title: string;
  items: { label: string; hint?: string; active?: boolean; onSelect: () => void }[];
  align?: "left" | "right";
}) {
  const [open, setOpen] = React.useState(false);
  const ref = React.useRef<HTMLDivElement>(null);
  const listRef = React.useRef<HTMLUListElement>(null);
  React.useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    listRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
    return () => document.removeEventListener("pointerdown", onDown);
  }, [open]);
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      setOpen(false);
      ref.current?.querySelector<HTMLButtonElement>("button")?.focus();
    }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const buttons = Array.from(listRef.current?.querySelectorAll<HTMLButtonElement>("button") ?? []);
      const i = buttons.indexOf(document.activeElement as HTMLButtonElement);
      buttons[(i + (e.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length]?.focus();
    }
  };
  return (
    <div ref={ref} className="relative" onKeyDown={onKey}>
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        title={title}
        onClick={() => setOpen((v) => !v)}
        className={GHOST}
      >
        {icon}
        <span className="hidden sm:inline">{label}</span>
        <ChevronDown className="h-3 w-3 opacity-60" />
      </button>
      {open && (
        <ul
          ref={listRef}
          role="menu"
          className={cn(
            "absolute z-30 mt-1 min-w-[12rem] border border-hairline bg-white p-1 shadow-md",
            align === "right" ? "right-0" : "left-0",
          )}
        >
          {items.map((it) => (
            <li key={it.label} role="none">
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setOpen(false);
                  it.onSelect();
                }}
                className={cn(
                  "flex w-full items-baseline justify-between gap-3 px-2.5 py-1.5 text-left text-sm hover:bg-surface-soft focus-visible:bg-surface-soft focus-visible:outline-none",
                  it.active ? "font-medium text-ink" : "text-body",
                )}
              >
                {it.label}
                {it.hint && <span className="text-[11px] text-muted">{it.hint}</span>}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Width of an element, tracked: the chart is drawn at the size it is
 * shown, so 12px labels stay 12px on a phone instead of shrinking. */
function useWidth<T extends HTMLElement>(): [React.RefCallback<T>, number] {
  const [width, setWidth] = React.useState(0);
  const observer = React.useRef<ResizeObserver | null>(null);
  const ref = React.useCallback((el: T | null) => {
    observer.current?.disconnect();
    if (!el) return;
    setWidth(el.getBoundingClientRect().width);
    observer.current = new ResizeObserver(([entry]) => {
      // Rounded to 8px steps so a scrollbar appearing does not redraw.
      setWidth(Math.round(entry.contentRect.width / 8) * 8);
    });
    observer.current.observe(el);
  }, []);
  return [ref, width];
}

const GHOST =
  "inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap border border-hairline bg-white px-2 font-mono text-[11px] text-muted transition-colors hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy";

const SELECT =
  "max-w-[220px] truncate border border-hairline bg-white px-1.5 py-1 text-xs text-ink focus:border-navy focus:outline-none";

/** The icon the insert menu and the query block's action share. */
export const ChartIcon = BarChart3;
