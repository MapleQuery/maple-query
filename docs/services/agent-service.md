# services/agent-service

FastAPI wrap around the `semantic-enrich` agent (the best-effort turn pipeline; see [ARCHITECTURE](../../ARCHITECTURE.md#how-a-question-is-answered)). Deployed to Cloud Run in `us-central1`; exposes SSE `/chat`, the `/politicians` profile endpoints, a public `/sql/run`, dataset browsing endpoints, and health probes to the web app.

Almost no business logic lives here — the routes marshal HTTP↔loop, enforce the bearer-token check, and stream the loop's typed events as SSE frames. The loop, tools, cache, event schema, guard, and executor all live in the sibling `services/semantic-enrich` package and are imported directly (path dependency via `tool.uv.sources`).

## Layout

```
services/agent-service/
├── Dockerfile
├── pyproject.toml
├── src/agent_service/
│   ├── __main__.py       # local `agent-service` CLI shim
│   ├── config.py         # AgentServiceSettings (env prefix MQAGENT_)
│   ├── app.py            # create_app + module-level `app`
│   ├── deps.py           # AppState + build_app_state (lifespan wiring)
│   ├── auth.py           # bearer-token dependency
│   ├── sse.py            # sync-iterator → async byte-stream adapter
│   └── routes/
│       ├── chat.py       # POST /chat (SSE)
│       ├── sql.py        # POST /sql/run
│       ├── datasets.py   # GET /datasets, /datasets/{id}, /datasets/{id}/columns
│       ├── corpus.py     # GET /corpus/stats
│       ├── politicians.py # GET /politicians, /politicians/{slug}
│       └── health.py     # GET /healthz, /readyz
└── tests/                # auth / cors / chat / sql / datasets / health / startup
```

## Endpoints

| Method | Path                              | Auth   | Purpose                                                                                              |
| ------ | --------------------------------- | ------ | ---------------------------------------------------------------------------------------------------- |
| POST   | `/chat`                           | Bearer | SSE stream of the 5.1 loop's typed events (`turn_start`…`done`). One request = one turn. A client disconnect cancels the turn (see "Client disconnect"). |
| POST   | `/chat/cancel`                    | Bearer | `{turn_id}` → `{cancelled}`. Stops a running turn by the `X-MQ-Turn` id the web relay put on its `/chat` request. Idempotent; `false` when the turn isn't running on this instance. |
| POST   | `/sql/run`                        | Bearer | Public wrap around the loop's `run_sql` tool. Identical guardrails. Powers the "edit this step" UI. |
| GET    | `/datasets`                       | Bearer | With `q`: VECTOR_SEARCH over `semantic.datasets`. Without: straight scan by `generated_at DESC`.     |
| GET    | `/datasets/{package_id}`          | Bearer | Single semantic row by exact `package_id` (title, summary, grain, measures, dimensions, coverage). The detail page uses this instead of searching its own UUID via `?q=`, which rarely returned the row. 404 when unknown. |
| GET    | `/datasets/{package_id}/columns`  | Bearer | Per-package column list from `semantic.columns`.                                                     |
| GET    | `/datasets/{package_id}/documents`| Bearer | Loaded source files from `raw.documents` (title, `source_url` download link, format, rows, published date). `is_representative` marks the doc the enrichment pass described, read back from `semantic.datasets.representative_document_id`. Downloads link straight to open.canada.ca — never proxied through this service. |
| GET    | `/politicians`                    | Bearer | The PM and 13 premiers with a coverage status per category, from the curated profile tables. Same functions as the agent's `politician_profile` tool. |
| GET    | `/politicians/{slug}`             | Bearer | One leader's profile: offices, per-category sources with status and reason, totals and newest records with government `source_url`s. |
| GET    | `/healthz`                        | —      | Cloud Run liveness. Always 200.                                                                      |
| GET    | `/readyz`                         | —      | OpenAI + BQ + snapshot canary. 503 if any fails. Cloud Run startup probe.                            |

`/sql/run`'s `status` widens PRD 5.2 §2.2 to match the loop's actual return surface: `ok | guard_rejected | column_not_in_doc | budget_exceeded | execution_error`. This keeps the model-invoked path and the public endpoint behavioural identical.

## Client disconnect

A turn whose client goes away before `done` (closed tab, Stop, navigation) is cancelled, so it stops spending OpenAI credit. Before Dec 2026 it wasn't, for two reasons:

1. **In the service.** ASGI cancellation stopped only the async byte stream, while the turn kept running on worker threads. A "you"-phrased question, whose research runs on its own thread beside the guard classifier, ran every remaining model and tool round. The log showed `terminal_state="unknown"` and `dollars=0`.
2. **In front of it.** Cloud Run's front end does not pass a client disconnect on to the container over HTTP/1.1. It keeps reading the SSE stream to the end, so the container never sees the client leave. This was checked live on 2026-12-20: the client dropped 10 s in, the request log shows the full 16 KB response read over 51 s, and the turn ran to `done`.

So a turn is cancelled by either of two signals:

- **Disconnect** (direct clients: local, CLI, anything not behind Cloud Run's HTTP/1.1 front end). `sse.TurnStreamingResponse` calls `on_close` when the response ends, on every path: normal end, Starlette's `http.disconnect` cancellation (uvicorn speaks ASGI 2.3), or a failed send. If the stream did not complete (`StreamState.completed`), the route trips the token. Starlette leaves the body generator suspended after a disconnect, so the cancel can't sit in a `finally` there.
- **`POST /chat/cancel {turn_id}`** (production). The web relay puts a random `X-MQ-Turn` UUID on each `/chat` request it forwards, never one from the browser. When the browser leaves, it calls `/chat/cancel` with that id. `AppState.turns` (`TurnRegistry`) maps the ids of turns running on this instance to their tokens, and the entry is released when the turn's `turn_finished` is logged. The registry is per instance and in memory, like the replay cache, so a cancel that lands on another instance returns `cancelled: false` and that turn runs on. At current traffic one instance serves nearly everything; Cloud Run session affinity would narrow the gap if that changes. If the stream is still open when the token trips, it ends with one `error` frame, `reason: "turn_cancelled"`.

Mechanics, for both:

- `routes/chat.py` gives each turn a `CancelToken` (`semantic_enrich.clients.turn_cancel`) through `AppState.run_turn(cancel=…)`.
- Once tripped, no new model or tool call starts, and the OpenAI call in flight is aborted at the socket (see the semantic-enrich doc, "Cancellation").
- A background thread (`turn-cancel-drain`) steps the turn until it unwinds (`sse.drain_cancelled`). `SerialIterator` serialises the steps, so the drain waits for a step already running on another thread. The drain lets the turn's `finally` blocks run (span closed, research worker stopped) and picks up its last cost reading. The thread then logs `turn_finished` once.
- A turn that completes is untouched: same events, same `turn_finished` fields, replay cache and idempotency unchanged. A cancelled turn writes nothing to the replay cache.

Tests: `tests/test_chat_cancel.py` runs the app under a real uvicorn server with a scripted model. It covers a dropped connection mid-turn, and `/chat/cancel` while the stream is still being read (the Cloud Run case). For each it checks that the in-flight call is aborted within 1 s, that no further model call follows, and that a single `cancelled` line is logged with cost so far. It also checks that cancel is idempotent and needs the bearer token, and that a completed turn still logs `done` and leaves no registry entry. The relay side is in [web](web.md) and `web/tests/relay.test.ts`.

## Auth

Shared bearer token, single value, `hmac.compare_digest` in `auth.py`. `MQAGENT_API_TOKEN` on the server (from Secret Manager). The web app holds it server-side only (`MAPLEQUERY_API_TOKEN`, read by its `/api/mq` relay); it is no longer in the browser bundle. Rotation: add a Secret Manager version, roll a new Cloud Run revision, update the Vercel env, redeploy the web app.

## CORS

Allow-list via `MQAGENT_CORS_ORIGINS` (comma-separated, exact match) plus `MQAGENT_CORS_ORIGIN_REGEX` for URLs whose host varies per deploy (Vercel previews). Default local: `http://localhost:3000`. Production adds `https://maple-query.vercel.app` in the exact list and a team-scoped regex for `maple-query-*-coles-projects-4b94bd7b.vercel.app` previews. `Access-Control-Allow-Credentials: false` — bearer token in header, no cookies.

## Configuration

Two settings layers:

- **`AgentServiceSettings`** (env prefix `MQAGENT_`) — auth token, CORS, port. Reads `MQAGENT_OPENAI_API_KEY` / `MQAGENT_GCP_PROJECT_ID` and forwards them into the loop's Settings so the Cloud Run manifest wires everything with one consistent prefix.
- **`semantic_enrich.config.settings.Settings`** (env prefix `WHENRICH_`) — the loop's own knobs: budgets, cache, retrieval `k`, guard caps, model rates. Reused verbatim.

### Observability

- **Braintrust** — when `BRAINTRUST_API_KEY` (or `MQAGENT_BRAINTRUST_API_KEY`) is set at startup, the OpenAI client is wrapped with `braintrust.wrap_openai` and every chat / embedding call flows to the `MQAGENT_BRAINTRUST_PROJECT` (default `maplequery`). On top of the auto-instrumentation, every `/chat` turn is wrapped in an `agent.run_turn` span parented to a per-conversation `session` root (see the semantic-enrich doc, "Agent span tracing"): `AppState.session_spans` maps `conversation_id → exported session-span string` (in-process LRU, best-effort — an instance restart mid-conversation starts a second session root). Missing key → no-op wrap, no traces, and the turn driver degrades to a plain `run_turn` passthrough. `WHENRICH_AGENT_TRACE_SESSIONS=false` disables the turn/session/tool spans while keeping the raw client wrap.
- **Prompt gauge** — startup logs `system_prompt_gauge` with the tiktoken count of the rendered system prompt (`system_prompt_tokens`, `prompt_hash`); the same count rides on every turn span's metadata.
- **Loop selection** — `WHENRICH_AGENT_LOOP_IMPL` (`v2` default post-cutover | `v1`) picks which orchestrator serves `/chat`: the v2 phase pipeline or the legacy v1 loop (see the semantic-enrich doc, "Turn pipeline v2"). Both ship in one image; flipping is a redeploy with one env var. Startup logs `loop_impl_selected`; `deps.build_app_state` builds the matching deps flavour via `semantic_enrich.core.agent_dispatch.build_loop_handle`, and routes drive turns through `AppState.run_turn` without importing either loop module.
- **`turn_records` request field** — the `/chat` body accepts an optional `turn_records` list: the client-held memory records the v2 loop emitted on prior turns (`turn_record` SSE event, one per turn, just before `done`). The web app stores them in localStorage and echoes them back; the server validates defensively (invalid records dropped with a log, never a 400) and stays stateless. v1 ignores the field.
- **v2 SSE event types** (additive; unknown types are skipped by v1-era consumers): `phase_start {phase}`, `guard_result {blocked, method, elapsed_ms, reason}`, `tool_started {tool, label}` (progress line shown beside the loader), `tool_result {tool, source, status, coverage, urls}`, `answer_check {links_stripped, unsupported_numbers, repaired, sentences_dropped, absolutes_scoped, coverage_line, citations}`, `plan_hint {records_used}`, `cache_hit {cache_key_prefix}`, `turn_record {record}`. `triage_result`, `verification`, `reformulation` and `suggestions` are no longer emitted.
- **Rollback procedure** — any correctness incident: redeploy with `WHENRICH_AGENT_LOOP_IMPL=v1` (minutes). The system guard alone: `WHENRICH_AGENT_GUARD_MODE=off`. Every deploy routes 100% of traffic to the new revision (`update-traffic --to-latest` in the deploy workflow), so a rollback is a redeploy or `update-traffic --to-revisions=<old>=100`.
- **PostHog (server-side)** — when `POSTHOG_API_KEY` (or `MQAGENT_POSTHOG_API_KEY`) is set, the service fires `chat_turn_finished` (per drained SSE stream) and `sql_run_finished` (per `POST /sql/run`) events. Host defaults to `https://us.i.posthog.com`; override via `MQAGENT_POSTHOG_HOST`. Missing key → capture calls no-op.
- **Signed-in user (`X-MQ-User`)** — the web relay adds this header from the server-side session only ([design](../design/accounts-postgres.md)); the bearer token is what makes it trustworthy. `/chat` accepts it only as a canonical UUID (`app_users.id`, `telemetry.parse_user_header`) and ignores anything else. A valid id becomes the PostHog `distinct_id` of `chat_turn_finished` (otherwise the `conversation_id`, as before; the event's `signed_in` property says which) and the `user_id` field of the `turn_finished` log. It is never passed into `ChatRequest`, so it cannot reach an answer, a prompt sent to OpenAI or a Braintrust trace (`tests/test_user_header.py`).

## Deployment

- **Region**: `us-central1`. The BigQuery datasets it reads are in `northamerica-northeast1`; queries run there (see [Where things live](../../ARCHITECTURE.md#where-things-live)).
- **Concurrency**: 80 in-flight requests per instance (matches Cloud Run default; the loop is I/O-bound).
- **Scaling**: `min_instances=0` live (checked 2026-12-17; it was 1 during the demo), `max_instances=10`. Scaling to zero also empties the in-memory replay cache.
- **Timeouts**: Cloud Run request 300s; loop wall-clock `WHENRICH_AGENT_TURN_TIMEOUT_SECONDS` (75s hard), research wraps up at 40s — the loop's own cap wins by design.
- **Image**: `gcr.io/<project>/agent-service:<sha>`. Multi-stage Dockerfile at repo root context; `uv sync --frozen --no-dev` in the builder, runtime image runs as non-root.

Terraform is `infra/terraform/agent_service.tf`. IAM grants: `roles/bigquery.dataViewer` on `raw` + `semantic` (and on `facts` and `curated`, granted by `infra/scripts/apply_stream_b.sh` / `apply_stream_c.sh`), `roles/bigquery.jobUser` on the project, `roles/secretmanager.secretAccessor` on `openai-api-key` and `mqagent-api-token`, `roles/logging.logWriter` for stdout → Cloud Logging.

## Local dev

```
cd services/agent-service
uv sync --extra dev
uv run agent-service                    # listens on :8080

# In another shell:
curl -s -H "Authorization: Bearer $TOKEN" http://localhost:8080/datasets | jq .
```

`MQAGENT_API_TOKEN`, `MQAGENT_OPENAI_API_KEY`, `MQAGENT_GCP_PROJECT_ID` must be set (or their `WHENRICH_*` / `OPENAI_API_KEY` / `GCP_PROJECT_ID` aliases).

## Tests

`uv run pytest`. All tests use fake BQ + OpenAI clients — no cloud credentials required.

- `test_auth.py` — missing / malformed / wrong / correct token, healthz bypasses auth.
- `test_cors.py` — preflight from allowed origins passes; disallowed origins get no allow-origin header.
- `test_chat_route.py` — scripted OpenAI response streams as SSE, terminates in `done`; malformed body → 422.
- `test_sql_route.py` — `SELECT 1` → `ok`; `INSERT` → `guard_rejected` with no BQ dry-run.
- `test_datasets_route.py` — scan / vector-search / column listing / 404 on unknown package.
- `test_healthz_readyz.py` — healthz always 200; readyz 503 on any canary failure.
- `test_chat_cancel.py` — disconnect mid-turn and `/chat/cancel` under a real uvicorn server: in-flight model call aborted, no later calls, one `cancelled` `turn_finished`; cancel idempotent and authenticated; a completed turn still logs `done`.
- `test_user_header.py` — `X-MQ-User` shape check, PostHog id and log field when valid, fallback when absent or malformed, never in the turn pipeline.
- `test_startup_config.py` — missing `MQAGENT_OPENAI_API_KEY` / `MQAGENT_GCP_PROJECT_ID` refuses to start.

## Continuous deployment

CD is wired via `.github/workflows/deploy-agent-service.yml`. On push to `main` touching `services/agent-service/**` or `services/semantic-enrich/**`:

1. Run `ruff`, `mypy --strict`, `pytest` against the agent-service tree, and `ruff` + the unit suite against semantic-enrich.
2. Build the image with the Dockerfile (context = repo root).
3. Push to Artifact Registry (`us-central1-docker.pkg.dev/<project>/agent-service/agent-service:<sha>`).
4. `gcloud run services update agent-service --image=<sha>`.
5. `gcloud run services update-traffic agent-service --to-latest`, so traffic follows the new revision even after a tagged no-traffic test revision pinned it (see [EVAL.md](../EVAL.md#testing-a-branch-on-cloud-run)).
6. Poll `/readyz` for 100s to confirm the new revision is serving.

Terraform manages the *shape* of the Cloud Run service (concurrency, scaling, probes, env, secrets); the workflow only rolls the image. `lifecycle.ignore_changes = [template[0].containers[0].image]` on the service keeps Terraform from reverting an image drift when it plans.

### Bootstrap (one-time, per operator)

**Fresh project only.** Terraform has no state for the `maplequery` project, so never run this `terraform apply` there: it would try to recreate everything ([INFRA.md](../INFRA.md)). This section records how CD was first wired.

Auth uses Workload Identity Federation — no long-lived JSON keys. Run once from an operator's box:

```
cd infra/terraform
terraform apply \
  -var "gcp_project_id=<project>" \
  -var "admin_users=[\"you@example.com\"]" \
  -var "agent_service_image=us-central1-docker.pkg.dev/<project>/agent-service/agent-service:bootstrap"
```

Then grab the outputs and paste them into GitHub → Settings → Secrets and variables → Actions → **Variables** (not secrets — WIF resource identifiers are safe to expose):

| GitHub repo variable        | Terraform output                     |
| --------------------------- | ------------------------------------ |
| `MQAGENT_GCP_PROJECT_ID`    | your GCP project id                  |
| `MQAGENT_WIF_PROVIDER`      | `cd_workload_identity_provider`      |
| `MQAGENT_CD_SERVICE_ACCOUNT`| `cd_service_account_email`           |
| `MQAGENT_IMAGE_REPO`        | `agent_service_image_base`           |
| `MQAGENT_REGION`            | `us-central1` (optional; default)    |
| `MQAGENT_SERVICE_NAME`      | `agent-service` (optional; default)  |

The initial `terraform apply` also creates the `openai-api-key` and `mqagent-api-token` secrets *without* versions. Add the initial versions manually:

```
echo -n "$OPENAI_API_KEY"    | gcloud secrets versions add openai-api-key      --data-file=-
echo -n "$MQAGENT_API_TOKEN" | gcloud secrets versions add mqagent-api-token   --data-file=-
```

For the "first ever" deploy the Cloud Run revision needs a real image, not the `:bootstrap` placeholder. Push a manual image once:

```
gcloud auth configure-docker us-central1-docker.pkg.dev
docker build -f services/agent-service/Dockerfile -t us-central1-docker.pkg.dev/<project>/agent-service/agent-service:bootstrap .
docker push us-central1-docker.pkg.dev/<project>/agent-service/agent-service:bootstrap
```

From that point on, every push to `main` (touching the service trees) triggers the workflow and deploys the new SHA.

## Observability

- **Cloud Run stdout logs** → Cloud Logging as structlog JSON. `resource.type="cloud_run_revision"`.
- **Structured event of note**: `turn_finished` at the end of every `/chat`, carrying `{conversation_id, tool_calls, dollars, elapsed_ms, terminal_state, user_id}` (`user_id` is null for anonymous turns). Grep this to spot-check demo sessions. `terminal_state` is `done | error | cancelled`. A `cancelled` line adds `cancel_reason` (`client_disconnected`, or `client_cancelled` from `/chat/cancel`), `cancelled_at_ms` (when the client left) and `unwound` (`cancelled`: stopped at its next model or tool call; `completed`: it needed no further call; `error`). Its `dollars` and `tool_calls` are the spend so far: the last `cost_update` reading (v2 emits a final one on cancellation, so web-search spend is included) and the tool results completed. Tokens of the aborted in-flight call aren't known, because OpenAI never returned its usage. PostHog `chat_turn_finished` carries the same `terminal_state` and figures.
- **`turn_cancel_request {turn_id, found}`**: one per `POST /chat/cancel`.
- **Per-call lines**: `research_call {round, tokens_in, tokens_out, tool_calls, elapsed_ms}` for each research model call. On a cancelled turn there are two more: `openai_call_aborted {method, call_ms}` when a call in flight was cut off, and `openai_call_refused {method}` when the turn tried to start a call after the token tripped. With `turn_finished`, these show in Cloud Logging whether a turn kept calling the model after its client left.
- **Cloud Run built-ins**: request count / latency / instance count. No custom metrics for M4.
