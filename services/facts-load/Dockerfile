# facts-load image. Build context = repo root (the schemas are shared
# with Terraform and copied in):
#
#   gcloud builds submit --project=maplequery --region=northamerica-northeast1 \
#     --config=services/facts-load/cloudbuild.yaml \
#     --substitutions=_IMAGE=northamerica-northeast1-docker.pkg.dev/maplequery/facts-load/facts-load:<sha> .

FROM python:3.12-slim AS builder
COPY --from=ghcr.io/astral-sh/uv:0.5.14 /uv /usr/local/bin/uv
ENV UV_LINK_MODE=copy UV_COMPILE_BYTECODE=1 UV_PYTHON_DOWNLOADS=never PYTHONDONTWRITEBYTECODE=1
WORKDIR /app/services/facts-load
COPY services/facts-load /app/services/facts-load
RUN uv sync --frozen --no-dev

FROM python:3.12-slim AS runtime
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 \
    PATH="/app/services/facts-load/.venv/bin:$PATH" \
    FACTS_SCHEMAS_DIR=/app/infra/terraform/schemas
RUN groupadd --system --gid 65532 nonroot \
    && useradd --system --uid 65532 --gid nonroot --no-create-home nonroot
COPY --from=builder --chown=nonroot:nonroot /app /app
COPY --chown=nonroot:nonroot infra/terraform/schemas /app/infra/terraform/schemas
USER nonroot
WORKDIR /app
ENTRYPOINT ["facts-load"]
CMD ["run"]
