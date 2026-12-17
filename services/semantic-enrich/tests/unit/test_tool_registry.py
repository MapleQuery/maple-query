from __future__ import annotations

from types import SimpleNamespace

import pytest

from semantic_enrich.config.settings import Settings
from semantic_enrich.core import agent_tools, tool_registry
from semantic_enrich.core.tool_registry import DuplicateToolError, ToolSpec


def _spec(name: str = "t_probe", **kw: object) -> ToolSpec:
    return ToolSpec(
        name=name,
        description="d",
        parameters={"type": "object", "properties": {}},
        impl=lambda *, ctx, args: {"status": "ok"},
        **kw,  # type: ignore[arg-type]
    )


def test_register_is_one_line_and_dispatchable() -> None:
    spec = tool_registry.register(_spec())
    try:
        assert "t_probe" in tool_registry.names()
        ctx = SimpleNamespace(settings=Settings(agent_trace_sessions=False))  # type: ignore[call-arg]
        out = agent_tools.dispatch(ctx=ctx, tool_name="t_probe", args={})  # type: ignore[arg-type]
        assert out == {"status": "ok"}
        schema = spec.responses_schema()
        assert schema["type"] == "function" and schema["name"] == "t_probe"
    finally:
        tool_registry.unregister("t_probe")


def test_duplicate_name_rejected() -> None:
    tool_registry.register(_spec())
    try:
        with pytest.raises(DuplicateToolError):
            tool_registry.register(_spec())
    finally:
        tool_registry.unregister("t_probe")


def test_gated_tools_follow_settings() -> None:
    off = Settings()  # type: ignore[call-arg]
    names = {s["name"] for s in agent_tools.responses_tool_schemas(off)}
    assert "run_sql" not in names and "person_record" not in names
    assert "get_statcan_data" in names and "query_open_canada" in names
    on = off.model_copy(update={"agent_warehouse_tools_enabled": True, "agent_people_enabled": True})
    names_on = {s["name"] for s in agent_tools.responses_tool_schemas(on)}
    assert {"run_sql", "person_record"} <= names_on
