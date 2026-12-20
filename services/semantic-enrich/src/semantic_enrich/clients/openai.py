"""OpenAI client surface: `OpenAIClient` Protocol + `RealOpenAIClient` impl.

Two production surfaces:

- `embed(texts)` — text-embedding-3-small vectors. Owned by 4.7; used by
  the embed / reembed pipelines and by the 4.6 harness at question time.
- `generate_structured(prompt, schema, ...)` — Structured Outputs
  (strict JSON Schema) via chat.completions. Added by 4.6 for
  single-shot SQL generation.

One vendor, one key, one timeout, one retry policy for both surfaces.
Vectors returned by `embed()` carry the model's native dimensionality;
callers assert against `Settings.openai_embedding_dim` so a
model/config mismatch fails loudly at the batch boundary rather than
silently corrupting the warehouse.
"""
from __future__ import annotations

import json
from dataclasses import dataclass, field
from typing import Any, Protocol, runtime_checkable

from openai import OpenAI
from tenacity import Retrying

from semantic_enrich.clients.turn_cancel import abortable_http_client
from semantic_enrich.providers.braintrust_tracing import wrap_openai_client
from semantic_enrich.providers.openai_retry import openai_retry_policy


@dataclass(frozen=True)
class StructuredGenerationResult:
    """Return shape of `generate_structured`.

    `parsed` is the schema-conforming dict; `tokens_in` / `tokens_out`
    come straight off the OpenAI usage block and feed the eval report's
    aggregate cost accounting.
    """

    parsed: dict[str, Any]
    tokens_in: int
    tokens_out: int


@dataclass(frozen=True)
class ChatToolCall:
    """One tool call in an assistant response.

    `arguments` is the parsed JSON object; the OpenAI SDK returns it
    as a string but the client parses it once at the boundary so
    downstream code doesn't repeat the work.
    """

    id: str
    name: str
    arguments: dict[str, Any]


@dataclass(frozen=True)
class ChatCompletionResult:
    """Return shape of `chat_with_tools`.

    Either `tool_calls` is non-empty (model wants another loop
    iteration) or `content` is non-empty (final assistant message).
    Exactly one is populated by construction of an OpenAI chat
    completion, but the caller checks both anyway.
    """

    content: str
    tool_calls: list[ChatToolCall]
    tokens_in: int
    tokens_out: int
    finish_reason: str


@dataclass(frozen=True)
class ResponsesResult:
    """Return shape of `respond` (OpenAI Responses API).

    `tool_calls` carries the function calls the model asked for; each
    `ChatToolCall.id` is the Responses `call_id`, which the next request
    answers with a `function_call_output` item. `output` is the raw
    output item list (as plain dicts) for callers that read hosted-tool
    results, e.g. web_search sources and url_citation annotations.
    """

    response_id: str
    text: str
    tool_calls: list[ChatToolCall]
    tokens_in: int
    tokens_out: int
    status: str
    cached_tokens: int = 0
    reasoning_tokens: int = 0
    web_search_calls: int = 0
    output: list[dict[str, Any]] = field(default_factory=list)


@runtime_checkable
class OpenAIClient(Protocol):
    def embed(self, texts: list[str]) -> list[list[float]]:
        """Return one vector per input.

        All vectors are the model's native dimensionality; the caller
        asserts against `Settings.openai_embedding_dim`.
        """

    def generate_structured(
        self,
        *,
        prompt: str,
        schema: dict[str, Any],
        schema_name: str,
        model: str,
        temperature: float,
        max_tokens: int,
        timeout_s: float | None = None,
    ) -> StructuredGenerationResult:
        """Single-shot Structured Outputs call.

        `timeout_s` overrides the client-level request timeout for this
        call — used by callers with a hard per-call deadline (triage).

        `strict: true` at the vendor makes the response schema-conforming
        by construction. A schema violation despite that is a vendor
        regression, not a caller bug; the caller surfaces it as an
        `structured_output_violation` event and grades the question
        `sql_not_generated`.
        """

    def chat_with_tools(
        self,
        *,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]],
        model: str,
        temperature: float,
        max_tokens: int,
        parallel_tool_calls: bool = True,
    ) -> ChatCompletionResult:
        """One chat.completions call with tool calling enabled.

        Non-streaming for now — the loop wraps the eventual assistant
        text in a synthetic `message_delta` event so the FE UX is the
        same either way. Streaming is a follow-up when the CLI /
        HTTP surfaces prove they want per-token deltas.
        """


    def respond(
        self,
        *,
        model: str,
        input: list[dict[str, Any]] | str,  # noqa: A002 - the API field name
        tools: list[dict[str, Any]] | None = None,
        instructions: str | None = None,
        previous_response_id: str | None = None,
        reasoning_effort: str | None = None,
        max_output_tokens: int | None = None,
        tool_choice: str | dict[str, Any] = "auto",
        parallel_tool_calls: bool = True,
        include: list[str] | None = None,
        text_format: dict[str, Any] | None = None,
        timeout_s: float | None = None,
    ) -> ResponsesResult:
        """One Responses API call. Function tools and hosted tools
        (web_search) go in `tools`; a multi-step tool loop chains calls
        with `previous_response_id` and sends only the new
        `function_call_output` items as `input`."""


class RealOpenAIClient:
    """Concrete `OpenAIClient` backed by `openai.OpenAI`.

    Constructed once at process start (`for_settings`) and passed
    through the core runners as a parameter so tests can substitute
    `FakeOpenAIClient` at the Protocol boundary.
    """

    def __init__(
        self,
        *,
        api_key: str,
        embedding_model: str,
        request_timeout_s: float,
        max_retries: int,
        retry: Retrying | None = None,
        base_url: str | None = None,
    ) -> None:
        # `openai.OpenAI` itself supports `max_retries`, but we
        # centralise retry policy in tenacity so the shape matches
        # `bq_retry_policy`. Client-level max_retries=0 keeps the SDK
        # from double-retrying underneath us.
        # Wrap the raw OpenAI client with Braintrust tracing when a
        # Braintrust key was configured at startup. `wrap_openai_client`
        # is a no-op when tracing is disabled, so this call is safe in
        # every environment.
        # The abortable transport lets a cancelled turn shut the socket
        # of a call already in flight (see `clients.turn_cancel`).
        self._client = wrap_openai_client(
            OpenAI(
                api_key=api_key,
                timeout=request_timeout_s,
                max_retries=0,
                base_url=base_url,
                http_client=abortable_http_client(),
            )
        )
        self._embedding_model = embedding_model
        self._retry = retry if retry is not None else openai_retry_policy(
            max_attempts=max_retries,
        )

    @classmethod
    def for_settings(
        cls,
        *,
        api_key: str,
        embedding_model: str,
        request_timeout_s: float,
        max_retries: int,
    ) -> RealOpenAIClient:
        return cls(
            api_key=api_key,
            embedding_model=embedding_model,
            request_timeout_s=request_timeout_s,
            max_retries=max_retries,
        )

    def embed(self, texts: list[str]) -> list[list[float]]:
        vectors: list[list[float]] = []
        for attempt in self._retry:
            with attempt:
                response = self._client.embeddings.create(
                    model=self._embedding_model,
                    input=texts,
                )
                vectors = [list(datum.embedding) for datum in response.data]
        return vectors

    def generate_structured(
        self,
        *,
        prompt: str,
        schema: dict[str, Any],
        schema_name: str,
        model: str,
        temperature: float,
        max_tokens: int,
        timeout_s: float | None = None,
    ) -> StructuredGenerationResult:
        parsed: dict[str, Any] = {}
        tokens_in = 0
        tokens_out = 0
        # Per-request timeout override; the SDK accepts request options
        # on `create`. Omitted → client-level default applies.
        extra: dict[str, Any] = (
            {"timeout": timeout_s} if timeout_s is not None else {}
        )
        for attempt in self._retry:
            with attempt:
                response = self._client.chat.completions.create(
                    model=model,
                    messages=[{"role": "user", "content": prompt}],
                    temperature=temperature,
                    max_tokens=max_tokens,
                    **extra,
                    response_format={
                        "type": "json_schema",
                        "json_schema": {
                            "name": schema_name,
                            "strict": True,
                            "schema": schema,
                        },
                    },
                )
                content = response.choices[0].message.content or ""
                # `strict: true` means the response is schema-conforming;
                # a parse error here is a vendor regression, surfaced up
                # so the runner can log `structured_output_violation`.
                parsed = json.loads(content)
                usage = response.usage
                tokens_in = int(usage.prompt_tokens) if usage else 0
                tokens_out = int(usage.completion_tokens) if usage else 0
        return StructuredGenerationResult(
            parsed=parsed, tokens_in=tokens_in, tokens_out=tokens_out
        )

    def chat_with_tools(
        self,
        *,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]],
        model: str,
        temperature: float,
        max_tokens: int,
        parallel_tool_calls: bool = True,
    ) -> ChatCompletionResult:
        content = ""
        tool_calls: list[ChatToolCall] = []
        tokens_in = 0
        tokens_out = 0
        finish_reason = ""
        for attempt in self._retry:
            with attempt:
                # OpenAI SDK types messages/tools with strict TypedDicts;
                # the loop constructs them dynamically from tool-call
                # round-trips, which is broader than those TypedDicts by
                # necessity. The runtime shape matches — we round-trip
                # OpenAI's own output back to it.
                response = self._client.chat.completions.create(  # type: ignore[call-overload]
                    model=model,
                    messages=messages,
                    tools=tools,
                    tool_choice="auto",
                    parallel_tool_calls=parallel_tool_calls,
                    temperature=temperature,
                    max_tokens=max_tokens,
                )
                choice = response.choices[0]
                message = choice.message
                content = message.content or ""
                tool_calls = []
                for call in message.tool_calls or []:
                    fn = getattr(call, "function", None)
                    if fn is None:
                        continue
                    raw_args = getattr(fn, "arguments", "") or "{}"
                    try:
                        parsed_args = json.loads(raw_args)
                    except json.JSONDecodeError:
                        parsed_args = {}
                    tool_calls.append(
                        ChatToolCall(
                            id=str(call.id),
                            name=str(fn.name),
                            arguments=parsed_args,
                        )
                    )
                usage = response.usage
                tokens_in = int(usage.prompt_tokens) if usage else 0
                tokens_out = int(usage.completion_tokens) if usage else 0
                finish_reason = str(choice.finish_reason or "")
        return ChatCompletionResult(
            content=content,
            tool_calls=tool_calls,
            tokens_in=tokens_in,
            tokens_out=tokens_out,
            finish_reason=finish_reason,
        )

    def respond(
        self,
        *,
        model: str,
        input: list[dict[str, Any]] | str,  # noqa: A002 - the API field name
        tools: list[dict[str, Any]] | None = None,
        instructions: str | None = None,
        previous_response_id: str | None = None,
        reasoning_effort: str | None = None,
        max_output_tokens: int | None = None,
        tool_choice: str | dict[str, Any] = "auto",
        parallel_tool_calls: bool = True,
        include: list[str] | None = None,
        text_format: dict[str, Any] | None = None,
        timeout_s: float | None = None,
    ) -> ResponsesResult:
        kwargs: dict[str, Any] = {"model": model, "input": input}
        if tools:
            kwargs["tools"] = tools
            kwargs["tool_choice"] = tool_choice
            kwargs["parallel_tool_calls"] = parallel_tool_calls
        if instructions is not None:
            kwargs["instructions"] = instructions
        if previous_response_id is not None:
            kwargs["previous_response_id"] = previous_response_id
        if reasoning_effort is not None:
            kwargs["reasoning"] = {"effort": reasoning_effort}
        if max_output_tokens is not None:
            kwargs["max_output_tokens"] = max_output_tokens
        if include:
            kwargs["include"] = include
        if text_format is not None:
            kwargs["text"] = {"format": text_format}
        if timeout_s is not None:
            kwargs["timeout"] = timeout_s
        result: ResponsesResult | None = None
        for attempt in self._retry:
            with attempt:
                response = self._client.responses.create(**kwargs)
                result = parse_response(response)
        assert result is not None
        return result


def _dump(item: Any) -> dict[str, Any]:
    if isinstance(item, dict):
        return item
    dump = getattr(item, "model_dump", None)
    if callable(dump):
        out = dump(exclude_none=True)
        return out if isinstance(out, dict) else {}
    return {}


def parse_response(response: Any) -> ResponsesResult:
    """Normalise an SDK Response object (or an equivalent dict, in
    tests) into a `ResponsesResult`."""
    raw = _dump(response)
    output = [_dump(i) for i in raw.get("output") or []]
    texts: list[str] = []
    calls: list[ChatToolCall] = []
    web_calls = 0
    for item in output:
        kind = item.get("type")
        if kind == "message":
            for part in item.get("content") or []:
                if part.get("type") == "output_text":
                    texts.append(str(part.get("text") or ""))
        elif kind == "function_call":
            raw_args = item.get("arguments") or "{}"
            try:
                parsed = json.loads(raw_args) if isinstance(raw_args, str) else dict(raw_args)
            except (json.JSONDecodeError, TypeError, ValueError):
                parsed = {}
            if not isinstance(parsed, dict):
                parsed = {}
            calls.append(
                ChatToolCall(
                    id=str(item.get("call_id") or item.get("id") or ""),
                    name=str(item.get("name") or ""),
                    arguments=parsed,
                )
            )
        elif kind == "web_search_call":
            web_calls += 1
    usage = raw.get("usage") or {}
    in_details = usage.get("input_tokens_details") or {}
    out_details = usage.get("output_tokens_details") or {}
    return ResponsesResult(
        response_id=str(raw.get("id") or ""),
        text="".join(texts),
        tool_calls=calls,
        tokens_in=int(usage.get("input_tokens") or 0),
        tokens_out=int(usage.get("output_tokens") or 0),
        status=str(raw.get("status") or ""),
        cached_tokens=int(in_details.get("cached_tokens") or 0),
        reasoning_tokens=int(out_details.get("reasoning_tokens") or 0),
        web_search_calls=web_calls,
        output=output,
    )
