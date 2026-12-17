"use client";

import * as React from "react";
import { useParams } from "next/navigation";
import Link from "next/link";
import { ArrowLeft, ArrowRight, Copy, Check, Download } from "lucide-react";
import { ErrorNotice, PageHeader, SectionHeading } from "@/components/ui/page";
import { getDataset, getDatasetColumns, getDatasetDocuments } from "@/lib/api";
import {
  countGeneratedColumns,
  isGeneratedColumnName,
} from "@/lib/columns";
import { rememberDatasetTitles } from "@/lib/dataset-titles";
import type { ColumnInfo, DatasetSummary, DocumentInfo } from "@/lib/types";

export default function DatasetDetailPage() {
  const params = useParams<{ packageId: string }>();
  const packageId = params?.packageId ?? "";

  const [summary, setSummary] = React.useState<DatasetSummary | null>(null);
  const [columns, setColumns] = React.useState<ColumnInfo[]>([]);
  const [documents, setDocuments] = React.useState<DocumentInfo[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);

  const unnamedCount = React.useMemo(
    () => countGeneratedColumns(columns),
    [columns],
  );

  React.useEffect(() => {
    if (!packageId) return;
    const controller = new AbortController();
    setLoading(true);
    setError(null);

    Promise.all([
      getDatasetColumns(packageId, controller.signal),
      // Exact by-id lookup for the title + measures/dimensions/coverage.
      // Searching /datasets?q=<uuid> rarely returned the row itself, so
      // the header and tiles fell back to the raw UUID / blanks.
      getDataset(packageId, controller.signal).catch(
        () =>
          ({ package_id: packageId, title: "", summary: "" }) as DatasetSummary,
      ),
      // Source files are additive; a failure hides the section rather
      // than erroring the whole page.
      getDatasetDocuments(packageId, controller.signal).catch(() => ({
        package_id: packageId,
        documents: [],
      })),
    ])
      .then(([cols, ds, docs]) => {
        setColumns(cols.columns);
        setDocuments(docs.documents);
        setSummary(ds);
        // Free fill for the title cache the chips elsewhere read from.
        rememberDatasetTitles([ds]);
      })
      .catch((err) => {
        if ((err as Error).name === "AbortError") return;
        setError((err as Error).message || "Failed to load dataset");
      })
      .finally(() => setLoading(false));

    return () => controller.abort();
  }, [packageId]);

  return (
    <main className="mx-auto max-w-6xl px-4 py-10 md:px-6 md:py-14">
      <Link
        href="/datasets"
        className="label-caps mb-6 inline-flex items-center gap-1.5 text-[10px] text-muted hover:text-ink"
      >
        <ArrowLeft className="h-3.5 w-3.5" />
        All datasets
      </Link>

      {loading ? (
        <div aria-busy="true" aria-label="Loading dataset">
          <div className="rule-double"><div className="skeleton h-3 w-40" /></div>
          <div className="skeleton mt-8 h-10 w-3/4" />
          <div className="skeleton mt-4 h-4 w-full max-w-3xl" />
          <div className="skeleton mt-2 h-4 w-2/3" />
          <div className="skeleton mt-8 h-24" />
          <div className="skeleton mt-10 h-72" />
        </div>
      ) : error ? (
        <ErrorNotice title="Couldn't load this dataset">{error}</ErrorNotice>
      ) : summary ? (
        <>
          <PageHeader
            eyebrow={`Dataset${summary.grain ? ` · ${summary.grain}` : ""}`}
            aside="open.canada.ca"
            title={summary.title || packageId}
            lede={summary.summary || undefined}
            actions={
              <Link
                href={`/chat?ctx=${encodeURIComponent(packageId)}`}
                className="label-caps inline-flex h-10 items-center gap-1.5 bg-coral px-4 text-white transition-colors hover:bg-coral-active focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy focus-visible:ring-offset-2"
              >
                Ask about this <ArrowRight className="h-3.5 w-3.5" />
              </Link>
            }
          >
            <div className="mt-5">
              <PackageIdChip packageId={packageId} />
            </div>
            <MetaGrid
              summary={summary}
              columnCount={columns.length}
              fileCount={documents.length}
            />
          </PageHeader>

          {documents.length > 0 && (
            <section>
              <SectionHeading
                folio="01"
                title="Source files"
                meta={
                  <span className="font-mono text-[11px] text-muted">
                    {documents.length} file{documents.length === 1 ? "" : "s"}
                  </span>
                }
              />
              <div className="overflow-x-auto">
                <table className="w-full min-w-[560px] text-left text-sm">
                  <thead className="border-b border-rule">
                    <tr>
                      <Th>Title</Th>
                      <Th>Format</Th>
                      <Th>Rows</Th>
                      <Th>Published</Th>
                      <Th>Download</Th>
                    </tr>
                  </thead>
                  <tbody>
                    {documents.map((d) => (
                      <tr
                        key={d.document_id}
                        className="border-b border-hairline hover:bg-white/60"
                      >
                        <td className="max-w-md px-4 py-3 text-ink">
                          {d.title || `${d.document_id.slice(0, 8)}…`}
                        </td>
                        <td className="whitespace-nowrap px-4 py-3 font-mono text-[11px] uppercase text-muted">
                          {d.file_format}
                        </td>
                        <td className="whitespace-nowrap px-4 py-3 tabular-nums text-[12.5px] text-ink">
                          {d.row_count != null ? d.row_count.toLocaleString() : ""}
                        </td>
                        <td className="whitespace-nowrap px-4 py-3 tabular-nums text-[12.5px] text-muted">
                          {d.published_date ?? ""}
                        </td>
                        <td className="whitespace-nowrap px-4 py-3">
                          <a
                            href={d.source_url}
                            target="_blank"
                            rel="noopener noreferrer"
                            download
                            className="inline-flex items-center gap-1 text-sm text-navy hover:text-ink"
                          >
                            <Download className="h-4 w-4" />
                            <span className="sr-only">
                              Download {d.title || d.document_id}
                            </span>
                          </a>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          <section className="mt-14">
            <SectionHeading
              folio={documents.length > 0 ? "02" : "01"}
              title="Columns"
              className="mb-4"
              meta={
                <span className="font-mono text-[11px] text-muted">
                  {columns.length} tagged
                </span>
              }
            />
            {unnamedCount > 0 && (
              // Said once, here, instead of once per row. The enrichment
              // wrote a description for every unnamed column from its
              // values alone, which produced six near-identical
              // paragraphs that read as information and are not; those
              // are suppressed below.
              <p className="mb-4 border-l-[3px] border-amber bg-white px-4 py-3 text-[13px] leading-relaxed text-body">
                <span className="font-medium text-ink">
                  {unnamedCount === columns.length
                    ? "This dataset's columns have no names."
                    : `${unnamedCount} of ${columns.length} columns have no name.`}
                </span>{" "}
                The source file puts a title or a blank row above its
                header, so the loader numbered those columns by position
                instead. The values are intact — only the naming was lost,
                and a question can still reach a column by its positional
                key. Descriptions are hidden for them: they were inferred
                from the values alone and say nothing the samples do not.
              </p>
            )}
            <ul className="divide-y divide-hairline border-b border-ink md:hidden">
              {columns.map((c) => {
                const unnamed = isGeneratedColumnName(c.column_name);
                return (
                  <li key={c.column_name} className="py-4">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="break-all font-mono text-[12.5px] font-medium text-ink">
                        {c.column_name}
                      </span>
                      {c.semantic_type && (
                        <span className="border border-navy/25 bg-navy/[0.06] px-1.5 py-0.5 font-mono text-[10.5px] text-navy">
                          {c.semantic_type}
                        </span>
                      )}
                      {unnamed && (
                        <span className="border border-hairline px-1.5 py-0.5 text-[10px] text-muted">unnamed</span>
                      )}
                    </div>
                    {!unnamed && c.description && (
                      <p className="mt-1.5 text-[13px] leading-relaxed text-body">{c.description}</p>
                    )}
                    {(c.sample_values ?? []).length > 0 && (
                      <p className="mt-1.5 break-words font-mono text-[11px] text-muted">
                        {(c.sample_values ?? []).slice(0, 3).map((v) => String(v)).join(", ")}
                      </p>
                    )}
                  </li>
                );
              })}
              {columns.length === 0 && (
                <li className="py-6 text-center text-sm text-muted">No column metadata indexed yet.</li>
              )}
            </ul>
            <div className="hidden overflow-x-auto md:block">
              <table className="w-full min-w-[720px] border-b border-ink text-left text-sm">
                <thead className="border-b border-rule">
                  <tr>
                    <Th>Name</Th>
                    <Th>Semantic type</Th>
                    <Th>Description</Th>
                    <Th>Sample values</Th>
                  </tr>
                </thead>
                <tbody>
                  {columns.map((c) => {
                    const unnamed = isGeneratedColumnName(c.column_name);
                    return (
                    <tr
                      key={c.column_name}
                      className="border-b border-hairline align-top last:border-0 hover:bg-white/60"
                    >
                      <td className="whitespace-nowrap px-4 py-3 font-mono text-[12.5px] font-medium text-ink">
                        {c.column_name}
                        {unnamed && (
                          <span className="ml-2 border border-hairline px-1.5 py-0.5 font-sans text-[10px] font-normal text-muted">
                            unnamed
                          </span>
                        )}
                      </td>
                      <td className="whitespace-nowrap px-4 py-3">
                        {c.semantic_type ? (
                          <span className="border border-navy/25 bg-navy/[0.06] px-1.5 py-0.5 font-mono text-[10.5px] text-navy">
                            {c.semantic_type}
                          </span>
                        ) : null}
                      </td>
                      <td className="max-w-md px-4 py-3 text-body">
                        {unnamed ? (
                          <span className="text-muted">—</span>
                        ) : (
                          c.description || null
                        )}
                      </td>
                      <td className="px-4 py-3 tabular-nums text-[11px] text-muted">
                        {(c.sample_values ?? [])
                          .slice(0, 3)
                          .map((v) => String(v))
                          .join(", ")}
                      </td>
                    </tr>
                    );
                  })}
                  {columns.length === 0 && (
                    <tr>
                      <td colSpan={4} className="px-4 py-6 text-center text-sm text-muted">
                        No column metadata indexed yet.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </section>

          <section className="mt-14">
            <div className="flex flex-col gap-4 border border-ink bg-white p-6 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <h3 className="font-serif text-2xl font-light text-ink">
                  Ready to query?
                </h3>
                <p className="mt-1 text-sm text-muted">
                  Open the chat with this dataset as the starting frame.
                </p>
              </div>
              <Link
                href={`/chat?ctx=${encodeURIComponent(packageId)}`}
                className="label-caps inline-flex h-11 shrink-0 items-center justify-center gap-1.5 bg-coral px-5 text-white transition-colors hover:bg-coral-active focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy focus-visible:ring-offset-2"
              >
                Ask a question <ArrowRight className="h-3.5 w-3.5" />
              </Link>
            </div>
          </section>
        </>
      ) : null}
    </main>
  );
}

function PackageIdChip({ packageId }: { packageId: string }) {
  const [copied, setCopied] = React.useState(false);
  return (
    <button
      type="button"
      onClick={async () => {
        await navigator.clipboard.writeText(packageId);
        setCopied(true);
        setTimeout(() => setCopied(false), 1400);
      }}
      title="Copy package id"
      className="inline-flex max-w-full items-center gap-1.5 border border-hairline bg-white px-2 py-1 font-mono text-[11px] text-muted transition-colors hover:border-ink hover:text-ink"
    >
      {copied ? <Check className="h-3 w-3 text-success" /> : <Copy className="h-3 w-3" />}
      <span className="truncate">{copied ? "Copied" : packageId}</span>
    </button>
  );
}

function Th({ children }: { children: React.ReactNode }) {
  return (
    <th className="label-caps px-4 py-2.5 text-[10px] font-medium text-muted">
      {children}
    </th>
  );
}

function MetaGrid({
  summary,
  columnCount,
  fileCount,
}: {
  summary: DatasetSummary;
  columnCount: number;
  fileCount: number;
}) {
  const coverage =
    summary.date_range_start && summary.date_range_end
      ? `${summary.date_range_start} → ${summary.date_range_end}`
      : (summary.date_range_start ?? "");
  const measures = summary.measures ?? [];
  const dimensions = summary.dimensions ?? [];

  // `always` tiles render even when empty (they describe the dataset's
  // shape); the rest are hidden when blank so a first-time user never
  // sees a labelled empty box. `hint` is plain-English microcopy — the
  // raw terms (measures/dimensions/coverage) are data-warehouse jargon.
  const tiles: {
    label: string;
    value: string;
    hint: string;
    always?: boolean;
  }[] = [
    {
      label: "Columns",
      value: String(columnCount),
      hint: "Fields described in this dataset",
      always: true,
    },
    {
      label: "Files",
      value: fileCount > 0 ? String(fileCount) : "",
      hint: "Downloadable source files",
    },
    {
      label: "Coverage",
      value: coverage,
      hint: "Time period the data spans",
    },
    {
      label: "Measures",
      value: measures.slice(0, 3).join(", "),
      hint: "Numbers you can total or chart",
    },
    {
      label: "Dimensions",
      value: dimensions.slice(0, 3).join(", "),
      hint: "Categories to group or filter by",
    },
  ].filter((t) => t.always || t.value !== "");

  return (
    <dl className="mt-8 flex flex-wrap gap-px border border-hairline bg-hairline">
      {tiles.map((t) => (
        <div key={t.label} className="min-w-0 flex-[1_1_180px] bg-white px-4 py-3.5">
          <dt className="label-caps text-[10px] text-muted">{t.label}</dt>
          <dd className="mt-2 truncate font-serif text-lg text-ink" title={t.value}>
            {t.value || "—"}
          </dd>
          <p className="mt-1 text-[11px] leading-tight text-muted">
            {t.hint}
          </p>
        </div>
      ))}
    </dl>
  );
}
