"""Asks the AI models, over their OpenAI-style streaming interface.

If the first model fails, or is slow to start, the next one is asked as well. The first to produce anything wins.
"""

import asyncio
import json
import logging
import math
import random
import re
import string
import time
from collections.abc import AsyncIterator, Callable
from dataclasses import dataclass, field
from typing import Any

import httpx

from .channel import secure
from .config import config

log = logging.getLogger("ai")

Message = dict[str, Any]
ToolCall = dict[str, Any]


@dataclass
class Request:
    system: str
    messages: list[Message]
    tools: list[dict[str, Any]] = field(default_factory=list)
    on_text: Callable[[str], None] | None = None
    # The answer broke off. Return True if none of it has been spoken, and another model can start again.
    on_restart: Callable[[], bool] | None = None


@dataclass
class Answer:
    text: str
    tool_calls: list[ToolCall]
    provider: str


@dataclass(eq=False)
class Provider:
    name: str
    url: str
    key: str
    model: str
    effort: str | None
    paused_until: float = 0
    # What is left of the free limits, as the provider last reported it.
    tokens_left: float = math.inf
    tokens_per_minute: float = 0
    tokens_at: float = 0
    tokens_back: float = 0
    requests_left: float = math.inf
    requests_back: float = 0

    def tokens_now(self, now: float) -> float:
        """The per-minute limit refills steadily, so part of it is back after a few seconds."""
        if self.tokens_back <= now:
            return math.inf
        return self.tokens_left + (now - self.tokens_at) / 60 * self.tokens_per_minute

    def usable(self, now: float, size: float) -> bool:
        has_requests = self.requests_left > 0 or self.requests_back <= now
        return self.paused_until <= now and has_requests and self.tokens_now(now) >= size


class ProviderError(Exception):
    pass


def _effort_for(model: str) -> str | None:
    """Replies must start quickly, so every model thinks as little as it allows."""
    for part, effort in [("gemini", "minimal"), ("gpt-oss", "low"), ("qwen", "none")]:
        if part in model:
            return effort
    return None


providers: list[Provider] = []


def load_providers() -> None:
    groq, gemini = config.groq, config.gemini
    listed = [("groq", groq, m) for m in groq.models] + [("gemini", gemini, gemini.model)]
    if groq.last_resort != "none":
        listed.append(("groq", groq, groq.last_resort))
    providers[:] = [Provider(name, s.url, s.key, model, _effort_for(model)) for name, s, model in listed if s.key]


load_providers()


def llm_ready() -> bool:
    return bool(providers)


def llm_names() -> list[str]:
    return [f"{p.name} {p.model}" for p in providers]


def unpause_all() -> None:
    """Forget rate-limit pauses. Used by the tests."""
    for p in providers:
        p.paused_until = 0
        p.tokens_left = p.requests_left = math.inf


_client: httpx.AsyncClient | None = None


def _http() -> httpx.AsyncClient:
    """Setting up a connection takes several round trips, so one client keeps them open between turns."""
    global _client
    if _client is None or _client.is_closed:
        _client = httpx.AsyncClient(
            verify=secure(),
            timeout=httpx.Timeout(None, connect=5),
            limits=httpx.Limits(max_connections=None, max_keepalive_connections=20, keepalive_expiry=90),
        )
    return _client


async def close_connections() -> None:
    if _client:
        await _client.aclose()


_warmed = -math.inf
_background: set[asyncio.Task[None]] = set()


def warm_up() -> None:
    """Opens or refreshes the connections while the caller is still talking. Doesn't use up any AI requests."""
    global _warmed
    if time.monotonic() - _warmed < 20:
        return
    _warmed = time.monotonic()
    for url, key in {p.url: p.key for p in providers}.items():
        task = asyncio.create_task(_touch(url, key))
        _background.add(task)
        task.add_done_callback(_background.discard)


async def _touch(url: str, key: str) -> None:
    try:
        await _http().get(f"{url}/models", headers={"authorization": f"Bearer {key}"}, timeout=5)
    except httpx.HTTPError:
        pass


def _seconds(text: str) -> float:
    """ "1h40m48s", "21.1s" and "450ms" in seconds."""
    units = {"ms": 0.001, "s": 1, "m": 60, "h": 3600}
    return sum(float(n) * units[unit] for n, unit in re.findall(r"([\d.]+)(ms|h|m|s)", text))


# After this long with no answer, ask a second model too and use whichever is first.
HEDGE_SECONDS = 0.9
FIRST_OUTPUT_SECONDS = 6
STALL_SECONDS = 6
# Still allowed in a turn that has already asked the caller something. Anything else waits for the answer.
AFTER_QUESTION = {"report_emergency", "transfer_to_staff"}
# How much more to read after a question, in case an urgent tool call follows it.
RUN_ON_CHARS = 40
# Replies are short. Free limits count this as if it were used, so a high number means fewer calls.
MAX_TOKENS = 500


def _wire_calls(p: Provider, calls: list[ToolCall], made_by: str | None) -> list[ToolCall]:
    """Gemini insists on a signature on tool calls, including ones another model made. Others reject the extra field."""
    if p.name == "gemini" and made_by == "gemini":
        return calls
    plain = [{k: v for k, v in c.items() if k != "extra_content"} for c in calls]
    if p.name == "gemini" and plain:
        plain[0]["extra_content"] = {"google": {"thought_signature": "skip_thought_signature_validator"}}
    return plain


def _wire_messages(p: Provider, system: str, messages: list[Message]) -> list[Message]:
    out: list[Message] = [{"role": "system", "content": system}]
    for m in messages:
        last = out[-1]
        if m["role"] == "user" and last["role"] == "user":
            last["content"] += f" {m['content']}"
        elif m["role"] == "assistant":
            calls = m.get("tool_calls")
            if not m["content"].strip() and not calls:
                continue
            # The clinic speaks first on a call, but some models expect the user to.
            if last["role"] == "system":
                out.append({"role": "user", "content": "(The call connects.)"})
            if last["role"] == "assistant" and not last.get("tool_calls") and not calls:
                last["content"] += f" {m['content']}"
            elif calls:
                wired = _wire_calls(p, calls, m.get("from"))
                out.append({"role": "assistant", "content": m["content"] or None, "tool_calls": wired})
            else:
                out.append({"role": "assistant", "content": m["content"]})
        else:
            out.append(dict(m))
    return out


class _Reader:
    """Puts one streamed answer together."""

    def __init__(self, req: Request, on_text: Callable[[str], None], on_tool: Callable[[], object]) -> None:
        self._has_tools = bool(req.tools)
        self._on_text = on_text
        self._on_tool = on_tool
        self.text = ""
        self.calls: dict[int, ToolCall] = {}
        self.finished = False
        self._asked = False
        self._ran_on = 0

    def line(self, line: str) -> None:
        if not line.startswith("data:"):
            return
        data = line[5:].strip()
        if data == "[DONE]":
            self.finished = True
            return
        chunk = json.loads(data)
        if chunk.get("error"):
            raise ProviderError(chunk["error"].get("message") or "stream error")
        if not chunk.get("choices"):
            return
        choice = chunk["choices"][0]
        if choice.get("finish_reason"):
            self.finished = True
        delta = choice.get("delta") or {}
        if delta.get("tool_calls"):
            self._on_tool()
        if delta.get("content"):
            self._words(delta["content"])
        for d in delta.get("tool_calls") or []:
            self._call(d)

    def _words(self, content: str) -> None:
        """Asking a question ends the turn. Models sometimes run on, answering for the caller or asking three things."""
        if self._asked:
            self._ran_on += len(content)
            return
        question = content.find("?") if self._has_tools else -1
        if question >= 0:
            self._asked = True
            self._ran_on = len(content) - question - 1
            content = content[: question + 1]
        self.text += content
        self._on_text(content)

    def _call(self, d: dict[str, Any]) -> None:
        # Some providers leave out the index and send each call whole.
        index = d.get("index")
        if index is None:
            index = len(self.calls) if d.get("id") else max(0, len(self.calls) - 1)
        if index not in self.calls:
            made_up = "call_" + "".join(random.choices(string.ascii_lowercase + string.digits, k=9))
            function = {"name": "", "arguments": ""}
            self.calls[index] = {"id": d.get("id") or made_up, "type": "function", "function": function}
        call = self.calls[index]
        function = d.get("function") or {}
        if function.get("name"):
            call["function"]["name"] = function["name"]
        if function.get("arguments"):
            call["function"]["arguments"] += function["arguments"]
        if d.get("extra_content"):
            call["extra_content"] = d["extra_content"]

    @property
    def ran_on(self) -> bool:
        return self._ran_on > RUN_ON_CHARS and not self.calls

    def answer(self, provider: str) -> Answer:
        # Some streams end without the closing marker. A whole sentence is good enough.
        whole = self._asked or (not self.calls and re.search(r"[.!?]\s*\Z", self.text))
        if not (self.finished or self.ran_on or whole):
            raise ProviderError("the answer was cut off")
        calls = [self.calls[i] for i in sorted(self.calls) if self.calls[i]["function"]["name"]]
        if self._asked:
            calls = [c for c in calls if c["function"]["name"] in AFTER_QUESTION]
        return Answer(self.text, calls, provider)


def _note_limits(p: Provider, headers: httpx.Headers) -> None:
    tokens = headers.get("x-ratelimit-remaining-tokens")
    if tokens is None:
        return
    now = time.monotonic()
    p.tokens_left = float(tokens)
    p.tokens_at = now
    p.tokens_per_minute = float(headers.get("x-ratelimit-limit-tokens", 0))
    p.tokens_back = now + _seconds(headers.get("x-ratelimit-reset-tokens", ""))
    p.requests_left = float(headers.get("x-ratelimit-remaining-requests", "inf"))
    p.requests_back = now + _seconds(headers.get("x-ratelimit-reset-requests", ""))


def _note_refusal(p: Provider, response: httpx.Response, body: str) -> None:
    if response.status_code == 429:
        try:
            wait = float(response.headers.get("retry-after", ""))
        except ValueError:
            wait = 0
        p.paused_until = time.monotonic() + (wait or (600 if re.search(r"(?i)per.?day|daily", body) else 30))
    elif response.status_code in (401, 403):
        p.paused_until = time.monotonic() + 60


async def _lines(response: httpx.Response) -> AsyncIterator[str]:
    """Splits only at real line ends. httpx's own version also splits at characters a model may write inside a line."""
    buffer = b""
    async for data in response.aiter_bytes():
        *lines, buffer = (buffer + data).split(b"\n")
        for line in lines:
            yield line.decode(errors="replace")
    if buffer:
        yield buffer.decode(errors="replace")


async def _stream_once(p: Provider, req: Request, reader: _Reader) -> Answer:
    began = time.perf_counter()
    first = 0.0
    slow = "slow to answer"
    try:
        async with asyncio.timeout(FIRST_OUTPUT_SECONDS) as limit:
            while True:
                body: dict[str, Any] = {
                    "model": p.model, "stream": True, "temperature": 0.3, "max_tokens": MAX_TOKENS,
                    "messages": _wire_messages(p, req.system, req.messages),
                }  # fmt: skip
                if req.tools:
                    body |= {"tools": req.tools, "tool_choice": "auto"}
                if p.effort:
                    body["reasoning_effort"] = p.effort
                headers = {"authorization": f"Bearer {p.key}"}
                async with _http().stream("POST", f"{p.url}/chat/completions", json=body, headers=headers) as response:
                    _note_limits(p, response.headers)
                    if response.status_code != 200:
                        why = (await response.aread()).decode(errors="replace")
                        if response.status_code == 400 and p.effort and re.search(r"(?i)reasoning|thinking", why):
                            p.effort = None
                            continue
                        _note_refusal(p, response, why)
                        raise ProviderError(f"{response.status_code} {why[:300]}")
                    async for line in _lines(response):
                        first = first or time.perf_counter()
                        slow = "stopped mid-answer"
                        limit.reschedule(asyncio.get_running_loop().time() + STALL_SECONDS)
                        reader.line(line)
                        if reader.ran_on:
                            break
                break
    except TimeoutError:
        raise ProviderError(slow) from None
    if config.timing:
        made = " ".join(c["function"]["name"] + c["function"]["arguments"] for c in reader.calls.values())
        print(
            f"          [{p.model} ({p.requests_left:g} left today) first {(first - began) * 1000:.0f} ms, "
            f"all {(time.perf_counter() - began) * 1000:.0f} ms{', ' + made if made else ''}]",
            flush=True,
        )
    return reader.answer(p.name)


def _size_of(req: Request) -> float:
    """Roughly how much of the per-minute limit a request uses."""
    return (len(req.system) + len(json.dumps(req.messages)) + len(json.dumps(req.tools))) / 4 + MAX_TOKENS


def _in_order(req: Request) -> list[Provider]:
    """Models with room left in their limits come first, in the order they are listed."""
    now = time.monotonic()
    size = _size_of(req)
    return sorted(providers, key=lambda p: not p.usable(now, size))


class _Race:
    """The models answering one request. The caller never hears two of them."""

    def __init__(self, req: Request) -> None:
        self._req = req
        self._order = _in_order(req)
        self._next = 0
        self._running: dict[Provider, asyncio.Task[Answer]] = {}
        self._winner: Provider | None = None
        self._spoke = False
        self._hedge: asyncio.TimerHandle | None = None
        self._result: asyncio.Future[Answer] = asyncio.get_running_loop().create_future()

    async def run(self) -> Answer:
        if not self._order:
            raise ProviderError("No AI model key is set")
        self._launch()
        try:
            return await self._result
        finally:
            self._stop_hedge()
            for task in self._running.values():
                task.cancel()

    def _stop_hedge(self) -> None:
        if self._hedge:
            self._hedge.cancel()
            self._hedge = None

    def _claim(self, p: Provider) -> bool:
        if self._result.done():
            return False
        if self._winner:
            return self._winner is p
        self._winner = p
        self._stop_hedge()
        for other, task in self._running.items():
            if other is not p:
                task.cancel()
        return True

    def _launch(self) -> None:
        if self._next >= len(self._order) or self._winner or self._result.done():
            return
        p = self._order[self._next]
        self._next += 1
        self._stop_hedge()
        if self._next < len(self._order):
            self._hedge = asyncio.get_running_loop().call_later(HEDGE_SECONDS, self._launch)

        def on_text(words: str) -> None:
            if self._claim(p) and self._req.on_text:
                self._spoke = True
                self._req.on_text(words)

        reader = _Reader(self._req, on_text, lambda: self._claim(p))
        task = asyncio.create_task(_stream_once(p, self._req, reader))
        self._running[p] = task
        task.add_done_callback(lambda t: self._finished(p, t))

    def _finished(self, p: Provider, task: asyncio.Task[Answer]) -> None:
        if task.cancelled():
            return
        error = task.exception()
        if self._result.done():
            return
        if not error:
            if self._claim(p):
                self._result.set_result(task.result())
            return
        if self._winner and self._winner is not p:
            return
        del self._running[p]
        log.warning("%s %s failed: %s", p.name, p.model, error or type(error).__name__)
        # Words already spoken can't be taken back. A tool call that broke off can be asked again.
        restart = self._req.on_restart
        if self._winner is p and self._spoke and not (restart and restart()):
            self._result.set_exception(error)
            return
        self._winner = None
        self._spoke = False
        if self._next < len(self._order):
            self._launch()
        elif not self._running:
            self._result.set_exception(error)


async def ask(req: Request) -> Answer:
    """Cancelling this stops every model still answering."""
    return await _Race(req).run()
