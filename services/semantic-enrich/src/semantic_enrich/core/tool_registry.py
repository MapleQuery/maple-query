"""The agent's tool registry: one place that lists every tool the
research model can call.

A tool is a `ToolSpec`: name, description, JSON-schema parameters, and an
implementation called as `impl(ctx=ToolContext, args=dict) -> dict`.
Registering is one line in `core/agent_tools.py`:

    tool_registry.register(facts_tools.QUERY_FACTS)

Rules every tool follows (checked by tests, not just stated here):

- The result is a JSON-serialisable dict with a `status` key
  ("ok", "no_match", "tool_error", "source_error", ...).
- A data-returning result carries a `coverage` block
  (`core.coverage.attach(result, Coverage(...))`).
- Links the model may cite are returned in the result (`cite_as`,
  `url`, `source_url`): the answer post-pass strips any link that no
  tool returned this turn unless its host is on the government
  allowlist.
- Guidance for the model ("use this for money/counts before web
  search") lives in the tool description, not in the system prompt.
  The system prompt has one editor (stream A).

This module imports nothing from the tool implementations, so a tool
module can import `ToolSpec` without a cycle.
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:  # pragma: no cover
    from semantic_enrich.config.settings import Settings

ToolImpl = Callable[..., dict[str, Any]]


@dataclass(frozen=True)
class ToolSpec:
    name: str
    description: str
    # JSON Schema object for the arguments.
    parameters: dict[str, Any]
    # Called as impl(ctx=<agent_tools.ToolContext>, args=<dict>).
    impl: ToolImpl
    # Settings gate; None = always on.
    enabled: Callable[[Settings], bool] | None = None
    # Short source label for traces and the turn record
    # ("statcan", "open.canada.ca", "parliament", "web", "facts", ...).
    source: str = ""

    def is_enabled(self, settings: Settings | None) -> bool:
        if self.enabled is None or settings is None:
            return self.enabled is None
        return bool(self.enabled(settings))

    def responses_schema(self) -> dict[str, Any]:
        """Function-tool definition for the OpenAI Responses API."""
        return {
            "type": "function",
            "name": self.name,
            "description": self.description,
            "parameters": self.parameters,
            "strict": False,
        }

    def chat_schema(self) -> dict[str, Any]:
        """Function-tool definition for chat.completions (legacy path)."""
        return {
            "type": "function",
            "function": {
                "name": self.name,
                "description": self.description,
                "parameters": self.parameters,
            },
        }


_REGISTRY: dict[str, ToolSpec] = {}


class DuplicateToolError(ValueError):
    pass


def register(spec: ToolSpec, *, replace: bool = False) -> ToolSpec:
    """Add a tool. Registering the same name twice is an error unless
    `replace=True` (tests, or a stream deliberately superseding a tool)."""
    if spec.name in _REGISTRY and not replace and _REGISTRY[spec.name] is not spec:
        raise DuplicateToolError(f"tool already registered: {spec.name}")
    _REGISTRY[spec.name] = spec
    return spec


def unregister(name: str) -> None:
    _REGISTRY.pop(name, None)


def get(name: str) -> ToolSpec | None:
    return _REGISTRY.get(name)


def names() -> list[str]:
    return list(_REGISTRY)


def specs(settings: Settings | None = None) -> list[ToolSpec]:
    """Enabled tools, in registration order. With `settings=None` only
    ungated tools are returned."""
    return [s for s in _REGISTRY.values() if s.is_enabled(settings)]


def responses_schemas(settings: Settings | None = None) -> list[dict[str, Any]]:
    return [s.responses_schema() for s in specs(settings)]


def chat_schemas(settings: Settings | None = None) -> list[dict[str, Any]]:
    return [s.chat_schema() for s in specs(settings)]
