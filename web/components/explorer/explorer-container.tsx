"use client";

import * as React from "react";
import {
  ArrowUp,
  Loader2,
  Pencil,
  Play,
  RefreshCw,
  Sparkles,
} from "lucide-react";
import { streamChat } from "@/lib/sse";
import { runSql } from "@/lib/api";
import {
  EMPTY_RESULT_ROWS,
  mergeRowsFrame,
  seedPreviewRows,
} from "@/lib/result-rows";
import {
  explorer as explorerStore,
  type ExplorerStep,
  type StoredExplorer,
} from "@/lib/storage";
import { SqlBlock } from "@/components/evidence/sql-block";
import { RowsTable } from "@/components/evidence/rows-table";
import { Textarea } from "@/components/ui/textarea";
import { cn, truncate, uuid } from "@/lib/utils";
import { useToast } from "@/components/ui/toast";

const SESSION_KEY = "explorer:current-v1";

export function ExplorerContainer() {
  const toast = useToast();
  const [session, setSession] = React.useState<StoredExplorer | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [prompt, setPrompt] = React.useState("");

  React.useEffect(() => {
    const id = typeof window !== "undefined"
      ? window.localStorage.getItem(SESSION_KEY)
      : null;
    if (id) {
      const stored = explorerStore.load(id);
      if (stored) {
        setSession(stored);
        return;
      }
    }
    createSession();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const createSession = React.useCallback(() => {
    const now = new Date().toISOString();
    const fresh: StoredExplorer = {
      id: uuid(),
      title: "Explorer session",
      createdAt: now,
      updatedAt: now,
      steps: [],
      activeStepId: null,
    };
    setSession(fresh);
    explorerStore.save(fresh);
    if (typeof window !== "undefined") {
      window.localStorage.setItem(SESSION_KEY, fresh.id);
    }
  }, []);

  const persist = React.useCallback((next: StoredExplorer) => {
    const stamped = { ...next, updatedAt: new Date().toISOString() };
    setSession(stamped);
    explorerStore.save(stamped);
  }, []);

  const activeStep = React.useMemo(() => {
    if (!session) return null;
    return session.steps.find((s) => s.id === session.activeStepId) ?? null;
  }, [session]);

  const handleAsk = async () => {
    if (!session) return;
    const q = prompt.trim();
    if (!q) return;
    setPrompt("");
    setBusy(true);

    const promptStep: Extract<ExplorerStep, { type: "prompt" }> = {
      type: "prompt",
      id: uuid(),
      text: q,
    };
    const sqlStepId = uuid();
    const sqlStep: Extract<ExplorerStep, { type: "sql" }> = {
      type: "sql",
      id: sqlStepId,
      sql: "",
      rows: [],
      rowCount: 0,
      status: "ok",
      sourceStepId: promptStep.id,
    };

    let workingSession: StoredExplorer = {
      ...session,
      steps: [...session.steps, promptStep, sqlStep],
      activeStepId: sqlStepId,
    };
    persist(workingSession);

    const controller = new AbortController();

    try {
      let sql = "";
      let result = EMPTY_RESULT_ROWS;
      let status: Extract<ExplorerStep, { type: "sql" }>["status"] = "ok";
      let reason: string | null = null;
      let elapsedMs: number | null = null;
      let bytesBilled: number | null = null;

      await streamChat(
        {
          conversation_id: uuid(),
          question: q,
          history: [],
        },
        {
          onEvent: (event) => {
            switch (event.name) {
              case "sql_guarded":
                sql = event.payload.sql_final;
                if (!event.payload.accepted) {
                  status = "guard_rejected";
                  reason = event.payload.reason;
                }
                break;
              case "sql_executed":
                result = seedPreviewRows(event.payload.sample_rows);
                elapsedMs = event.payload.elapsed_ms;
                bytesBilled = event.payload.bytes_billed;
                break;
              case "rows":
                result = mergeRowsFrame(result, event.payload);
                break;
              case "tool_error":
                status = "execution_error";
                reason = event.payload.message;
                break;
              case "budget_exceeded":
                status = "budget_exceeded";
                reason = `Cap ${event.payload.cap} reached for ${event.payload.which}.`;
                break;
            }
          },
          onDone: () => {
            workingSession = {
              ...workingSession,
              steps: workingSession.steps.map((s) =>
                s.id === sqlStepId && s.type === "sql"
                  ? {
                      ...s,
                      sql,
                      rows: result.rows,
                      rowCount: result.rows.length,
                      status,
                      reason,
                      elapsedMs,
                      bytesBilled,
                    }
                  : s,
              ),
            };
            persist(workingSession);
          },
          onError: (err) => {
            workingSession = {
              ...workingSession,
              steps: workingSession.steps.map((s) =>
                s.id === sqlStepId && s.type === "sql"
                  ? {
                      ...s,
                      sql,
                      rows: result.rows,
                      rowCount: result.rows.length,
                      status: "execution_error",
                      reason: err.message,
                    }
                  : s,
              ),
            };
            persist(workingSession);
          },
        },
        controller.signal,
      );
    } catch (err) {
      toast.show((err as Error).message ?? "Stream failed", "error");
    } finally {
      setBusy(false);
    }
  };

  const handleEditRun = async (stepId: string, newSql: string) => {
    if (!session) return;
    setBusy(true);
    try {
      const res = await runSql(newSql);
      persist({
        ...session,
        steps: session.steps.map((s) =>
          s.id === stepId && s.type === "sql"
            ? {
                ...s,
                sql: res.sql_final || newSql,
                rows: res.rows,
                rowCount: res.row_count,
                status: res.status,
                reason: res.reason,
                elapsedMs: res.elapsed_ms,
                bytesBilled: res.bytes_billed,
              }
            : s,
        ),
        activeStepId: stepId,
      });
    } catch (err) {
      toast.show((err as Error).message ?? "SQL run failed", "error");
    } finally {
      setBusy(false);
    }
  };

  const setActive = (stepId: string) => {
    if (!session) return;
    persist({ ...session, activeStepId: stepId });
  };

  if (!session) return null;

  return (
    <div className="flex min-h-[calc(100vh-4rem)] flex-col md:h-[calc(100vh-4rem)] md:min-h-0 md:flex-row">
      <section
        aria-label="Prompt + step chain"
        className="flex w-full shrink-0 flex-col border-b border-rule bg-surface-soft/40 max-md:max-h-[70vh] md:w-[360px] md:border-b-0 md:border-r lg:w-[420px]"
      >
        <div className="border-b border-ink p-4">
          <p className="label-caps text-[10px] text-muted">Explorer</p>
          <h2 className="mt-1 font-serif text-xl font-medium text-ink">
            Step chain
          </h2>
          <p className="mt-0.5 text-xs text-muted">
            Ask a question, review the SQL, then edit it directly. Every run
            goes through the guard.
          </p>
        </div>

        <div className="flex-1 space-y-3 overflow-y-auto px-4 py-4">
          {session.steps.length === 0 ? (
            <div className="ledger border border-dashed border-rule bg-white/60 p-6 text-center">
              <Sparkles className="mx-auto mb-3 h-4 w-4 text-coral" />
              <p className="font-serif text-[17px] text-ink">
                Ask a question to seed the chain.
              </p>
              <p className="mt-1 text-xs text-muted">
                Step 01 is your question; the SQL it produces becomes step 02.
              </p>
            </div>
          ) : (
            <ol className="space-y-3">
              {session.steps.map((step, i) => (
                <li key={step.id}>
                  {step.type === "prompt" ? (
                    <PromptCard
                      index={i}
                      text={step.text}
                      isActive={session.activeStepId === step.id}
                      onSelect={() => setActive(step.id)}
                    />
                  ) : (
                    <SqlStepCard
                      index={i}
                      step={step}
                      isActive={session.activeStepId === step.id}
                      onSelect={() => setActive(step.id)}
                      onRun={(sql) => handleEditRun(step.id, sql)}
                      running={busy && session.activeStepId === step.id}
                    />
                  )}
                </li>
              ))}
            </ol>
          )}
        </div>

        <div className="border-t border-hairline p-3">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              handleAsk();
            }}
            className="flex items-end gap-2 border border-ink bg-white p-2 shadow-md focus-within:ring-2 focus-within:ring-navy focus-within:ring-offset-2 focus-within:ring-offset-canvas"
          >
            <Textarea
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  handleAsk();
                }
              }}
              rows={1}
              placeholder="Ask a question to generate SQL…"
              className="max-h-40 min-h-[40px] flex-1 resize-none border-0 bg-transparent shadow-none focus-visible:ring-0"
              disabled={busy}
            />
            <button
              type="submit"
              disabled={busy || !prompt.trim()}
              className="grid h-10 w-10 shrink-0 place-items-center bg-coral text-white hover:bg-coral-active disabled:cursor-not-allowed disabled:bg-polar disabled:text-muted"
              aria-label="Send prompt"
            >
              {busy ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <ArrowUp className="h-4 w-4" />
              )}
            </button>
          </form>
          <button
            type="button"
            onClick={createSession}
            className="mt-2 inline-flex items-center gap-1 text-xs text-muted hover:text-ink"
          >
            <RefreshCw className="h-3 w-3" /> Reset session
          </button>
        </div>
      </section>

      <section
        aria-label="Active step result"
        className="flex min-h-[50vh] min-w-0 flex-1 flex-col overflow-y-auto p-4 md:min-h-0 md:p-6"
      >
        {activeStep && activeStep.type === "sql" ? (
          <ActiveStepView
            step={activeStep}
            onRun={(sql) => handleEditRun(activeStep.id, sql)}
            busy={busy}
          />
        ) : (
          <div className="grid flex-1 place-items-center">
            <div className="ledger max-w-md border border-dashed border-rule bg-white/50 p-8 text-center">
              <Sparkles className="mx-auto mb-3 h-5 w-5 text-coral" />
              <p className="font-serif text-lg text-ink">
                Ask a question or pick a step to see its rows here.
              </p>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}

function PromptCard({
  index,
  text,
  isActive,
  onSelect,
}: {
  index: number;
  text: string;
  isActive: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onSelect}
      className={cn(
        "block w-full border border-l-[3px] p-3 text-left transition-colors",
        isActive
          ? "border-ink border-l-coral bg-white"
          : "border-hairline border-l-hairline bg-white/70 hover:border-ink hover:bg-white",
      )}
    >
      <div className="mb-1 flex items-center gap-2">
        <span className="font-mono text-[10px] text-muted">
          {String(index + 1).padStart(2, "0")}
        </span>
        <span className="label-caps text-[10px] text-coral">Prompt</span>
      </div>
      <p className="line-clamp-3 font-serif text-[15px] leading-snug text-ink">{text}</p>
    </button>
  );
}

function SqlStepCard({
  index,
  step,
  isActive,
  onSelect,
  onRun,
  running,
}: {
  index: number;
  step: Extract<ExplorerStep, { type: "sql" }>;
  isActive: boolean;
  onSelect: () => void;
  onRun: (sql: string) => void | Promise<void>;
  running: boolean;
}) {
  const statusChip: Record<typeof step.status, { label: string; className: string }> = {
    ok: { label: "ok", className: "border-success/40 text-success" },
    guard_rejected: {
      label: "guard rejected",
      className: "border-error/40 text-error",
    },
    execution_error: {
      label: "error",
      className: "border-error/40 text-error",
    },
    budget_exceeded: {
      label: "budget",
      className: "border-amber/50 text-gold-text",
    },
    column_not_in_doc: {
      label: "col not found",
      className: "border-amber/50 text-gold-text",
    },
  };
  const chip = statusChip[step.status] ?? statusChip.ok;

  return (
    <button
      type="button"
      onClick={onSelect}
      className={cn(
        "block w-full border border-l-[3px] p-3 text-left transition-colors",
        isActive
          ? "border-ink border-l-coral bg-white"
          : "border-hairline border-l-hairline bg-white/70 hover:border-ink hover:bg-white",
      )}
    >
      <div className="mb-2 flex items-center gap-2">
        <span className="font-mono text-[10px] text-muted">
          {String(index + 1).padStart(2, "0")}
        </span>
        <span className="label-caps text-[10px] text-navy">
          SQL
        </span>
        <span
          className={cn(
            "border px-1.5 py-px font-mono text-[10px] uppercase tracking-wider",
            chip.className,
          )}
        >
          {chip.label}
        </span>
        {running && <Loader2 className="ml-auto h-3.5 w-3.5 animate-spin text-muted" />}
      </div>
      <pre className="line-clamp-3 whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-ink">
        {step.sql || "(streaming…)"}
      </pre>
      <p className="mt-2 flex items-center gap-2 font-mono text-[10px] text-muted">
        <span>{step.rowCount.toLocaleString()} rows</span>
        <span aria-hidden="true">·</span>
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onSelect();
          }}
          className="inline-flex items-center gap-1 hover:text-ink"
        >
          <Pencil className="h-3 w-3" /> edit
        </button>
      </p>
    </button>
  );
}

function ActiveStepView({
  step,
  onRun,
  busy,
}: {
  step: Extract<ExplorerStep, { type: "sql" }>;
  onRun: (sql: string) => void | Promise<void>;
  busy: boolean;
}) {
  const [draft, setDraft] = React.useState(step.sql);
  const [editing, setEditing] = React.useState(false);

  React.useEffect(() => {
    setDraft(step.sql);
    setEditing(false);
  }, [step.id, step.sql]);

  const run = async () => {
    await onRun(draft);
    setEditing(false);
  };
  const pending = busy;

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-1 flex-col gap-4">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <p className="font-mono text-[10px] uppercase tracking-wider text-muted">
            Active step
          </p>
          <h2 className="font-serif text-[1.75rem] font-medium leading-tight text-ink">
            {step.status === "ok"
              ? `${step.rowCount.toLocaleString()} rows`
              : truncate(step.reason ?? step.status, 90)}
          </h2>
          {step.elapsedMs != null && (
            <p className="font-mono text-[11px] text-muted">
              {step.elapsedMs} ms
              {step.bytesBilled != null && ` · ${step.bytesBilled} bytes billed`}
            </p>
          )}
        </div>
        <div className="flex items-center gap-2">
          {editing ? (
            <>
              <button
                type="button"
                onClick={() => {
                  setDraft(step.sql);
                  setEditing(false);
                }}
                className="border border-ink bg-white px-3 py-1.5 text-sm text-ink hover:bg-surface-soft"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={run}
                disabled={pending || draft.trim().length === 0}
                className="inline-flex items-center gap-1.5 bg-coral px-3 py-1.5 text-sm font-medium text-white hover:bg-coral-active disabled:cursor-not-allowed disabled:opacity-50"
              >
                {pending ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Play className="h-4 w-4" />
                )}
                Run
              </button>
            </>
          ) : (
            <button
              type="button"
              onClick={() => setEditing(true)}
              className="inline-flex items-center gap-1.5 border border-ink bg-white px-3 py-1.5 text-sm text-ink hover:bg-ink hover:text-white"
            >
              <Pencil className="h-4 w-4" /> Edit SQL
            </button>
          )}
        </div>
      </header>

      {editing ? (
        <Textarea
          autoFocus
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          rows={12}
          spellCheck={false}
          className="min-h-[280px] resize-y font-mono text-[13px] leading-relaxed"
        />
      ) : (
        <SqlBlock
          sql={step.sql || "-- awaiting SQL"}
          status={
            step.status === "ok"
              ? "accepted"
              : step.status === "guard_rejected"
                ? "rejected"
                : "pending"
          }
          reason={step.reason ?? null}
        />
      )}

      <RowsTable
        rows={step.rows}
        maxRows={100}
        caption={
          step.status !== "ok" && step.reason ? (
            <span className="text-error">{step.reason}</span>
          ) : (
            <span>
              First {Math.min(step.rows.length, 100)} of{" "}
              {step.rowCount.toLocaleString()} rows
            </span>
          )
        }
      />
    </div>
  );
}
