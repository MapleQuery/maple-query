# curate (Normalize, M3) as a Cloud Run Job image. Build context = repo
# root, so the shared BigQuery schemas (infra/terraform/schemas) ship with
# the code that reads them:
#
#   gcloud builds submit --project=maplequery --region=us-central1 \
#     --config=services/curate/cloudbuild.yaml \
#     --substitutions=_IMAGE=us-central1-docker.pkg.dev/maplequery/curate/curate:<sha> .
#
# The job runs `curate politicians` weekly (infra/terraform/curate_politicians.tf).

FROM python:3.12-slim AS builder
COPY --from=ghcr.io/astral-sh/uv:0.5.14 /uv /usr/local/bin/uv
ENV UV_LINK_MODE=copy \
    UV_COMPILE_BYTECODE=1 \
    UV_PYTHON_DOWNLOADS=never \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1
WORKDIR /app/services/curate
COPY services/curate /app/services/curate
RUN uv sync --frozen --no-dev

FROM python:3.12-slim AS runtime
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PATH="/app/services/curate/.venv/bin:$PATH" \
    CURATE_SCHEMAS_DIR=/app/infra/terraform/schemas \
    CURATE_POLITICIANS_SOURCES_DIR=/app/services/curate/sources/politicians
RUN groupadd --system --gid 65532 nonroot \
    && useradd --system --uid 65532 --gid nonroot --no-create-home nonroot
WORKDIR /app/services/curate
COPY --from=builder --chown=nonroot:nonroot /app/services/curate /app/services/curate
COPY --chown=nonroot:nonroot infra/terraform/schemas /app/infra/terraform/schemas
USER nonroot
ENTRYPOINT ["curate"]
CMD ["politicians"]
