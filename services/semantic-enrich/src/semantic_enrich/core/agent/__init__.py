"""The v2 turn pipeline: an explicit-phase orchestrator.

Phases: system guard, memory, research, answer check, with typed
interfaces (see pipeline.py). The v1 loop stays behind
a flag as the rollback path. Flag-gated
(`agent_loop_impl`) so both orchestrators run side by side; neither
imports the other (enforced by an import-linter contract).
"""

from semantic_enrich.core.agent.phases import PipelineDeps as PipelineDeps
from semantic_enrich.core.agent.phases import TurnContext as TurnContext
from semantic_enrich.core.agent.pipeline import run_turn as run_turn
from semantic_enrich.core.agent.pipeline import (
    run_turn_collected as run_turn_collected,
)
