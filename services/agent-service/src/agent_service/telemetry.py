"""PostHog server-side capture helpers.

The service fires two product-analytics events:

- `chat_turn_finished` — one per drained SSE stream, with tool-call
  count, dollars, elapsed ms, and the terminal state.
- `sql_run_finished` — one per `POST /sql/run`, with the guard status
  and bytes billed.

A missing key silences everything: `build_posthog_client` returns
`None` and `capture` is a no-op. That keeps unit tests and unconfigured
local runs quiet without conditional call sites everywhere.

`X-MQ-User` (set by the web relay from the server-side session, never by
the browser) names the signed-in app user. `parse_user_header` accepts it
only as a UUID; the chat route uses it as the PostHog `distinct_id` and as
a `user_id` field on the `turn_finished` log, and nowhere else. It never
reaches the turn pipeline, so it can't appear in an answer, in a prompt
sent to OpenAI, or in a Braintrust trace.
"""
from __future__ import annotations

import uuid
from typing import Any

import structlog

from agent_service.config import AgentServiceSettings

_log = structlog.get_logger("agent_service.telemetry")

USER_HEADER = "X-MQ-User"
# Random per-request id the web relay puts on `/chat`, and names again
# in `POST /chat/cancel` when the browser goes away.
TURN_HEADER = "X-MQ-Turn"


def parse_user_header(value: str | None) -> str | None:
    """Return the app user id from `X-MQ-User`, or `None`.

    The id is `app_users.id`, a UUID. Anything else (absent, empty,
    over-long, not a UUID) is ignored, and the caller falls back to the
    anonymous behaviour. The result is the canonical lowercase hyphenated
    form, so one user always maps to one PostHog person.
    """
    if not value:
        return None
    candidate = value.strip()
    # A canonical UUID is 36 characters; refuse anything longer before
    # parsing, and refuse the brace / urn / bare-hex spellings
    # `uuid.UUID` would otherwise accept.
    if len(candidate) != 36:
        return None
    try:
        parsed = uuid.UUID(candidate)
    except ValueError:
        return None
    canonical = str(parsed)
    if canonical != candidate.lower():
        return None
    return canonical


def parse_turn_header(value: str | None) -> str | None:
    """Return the relay's turn id from `X-MQ-Turn`, or `None`. Same
    canonical-UUID rule as `X-MQ-User`."""
    return parse_user_header(value)


def build_posthog_client(settings: AgentServiceSettings) -> Any:
    """Return a configured `posthog.Posthog` client, or `None` when no
    API key is set.

    Called once at startup by `build_app_state` and stored on
    `AppState.posthog`. Route handlers pass it to `capture(...)`.
    """
    if settings.posthog_api_key is None:
        return None
    try:
        from posthog import Posthog
    except ImportError:
        _log.warning("posthog_sdk_missing")
        return None
    return Posthog(  # type: ignore[no-untyped-call]
        project_api_key=settings.posthog_api_key.get_secret_value(),
        host=settings.posthog_host,
    )


def capture(
    client: Any,
    *,
    distinct_id: str,
    event: str,
    properties: dict[str, Any] | None = None,
) -> None:
    """Fire an event when a client is configured.

    PostHog's SDK swallows transport errors internally, but we still
    guard the call so an SDK regression can't take a request down.
    """
    if client is None:
        return
    try:
        client.capture(
            distinct_id=distinct_id,
            event=event,
            properties=properties or {},
        )
    except Exception as exc:  # pragma: no cover - defensive
        _log.warning("posthog_capture_failed", event=event, error=str(exc))
