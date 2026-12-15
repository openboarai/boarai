"""Per-connection WebSocket outbox: bounded fan-out without stalling runs.

Every broadcast used to ``await ws.send_json(...)`` inline on the run
executor's await chain. ``aiohttp`` awaits ``drain`` once its write buffer
exceeds the limit, so one slow reader (mobile link, suspended tab, hung
proxy) stalled the whole LLM stream for every client on that session.

An outbox decouples the two: broadcasts enqueue and return, a dedicated
writer task drains per connection. Streaming frames are droppable (the UI
re-syncs from the session at run end), structural frames are not.
"""

from __future__ import annotations

import asyncio
import logging
from collections import deque
from typing import Any, Deque, Dict, Optional, Tuple

logger = logging.getLogger(__name__)

#: High-frequency frames that may be dropped when a client falls behind.
#: Losing one costs at most a slice of live text; the terminal reload repairs it.
DROPPABLE_TYPES = frozenset({
    "run.chunk",
    "run.thinking",
    "run.tool.output",
    "extension.deps_progress",
})

#: Frames a slow connection may have queued before new ones are dropped.
DEFAULT_MAX_BUFFERED = 256

#: One frame's write may not take longer than this before the socket is dropped.
SEND_TIMEOUT_SECONDS = 15.0

# A queued frame: (message, waiter). `wait ≠ None` asks the writer to report
# completion, which is how request responses keep their ordering guarantee.
_Item = Tuple[Optional[Dict[str, Any]], Optional["asyncio.Future[bool]"]]


class WSOutbox:
    """Bounded send queue plus a writer task for one WebSocket connection."""

    def __init__(
        self,
        ws: Any,
        *,
        max_buffered: int = DEFAULT_MAX_BUFFERED,
        send_timeout: float = SEND_TIMEOUT_SECONDS,
    ) -> None:
        """Create an outbox for `ws`; call :meth:`start` to begin draining."""
        self._ws = ws
        self._items: Deque[_Item] = deque()
        self._wake: Optional[asyncio.Event] = None
        self._max_buffered = max_buffered
        self._send_timeout = send_timeout
        self._task: Optional["asyncio.Task[None]"] = None
        self._inflight: Optional["asyncio.Future[bool]"] = None
        self._buffered_stream = 0
        self._dropped = 0
        self._closed = False

    # -- lifecycle ---------------------------------------------------------
    def start(self) -> None:
        """Spawn the writer task (one per connection)."""
        if self._task is not None or self._closed:
            return
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        self._wake = asyncio.Event()
        self._task = loop.create_task(self._drain())

    async def close(self) -> None:
        """Stop the writer and fail any queued frames."""
        self._closed = True
        self._wakeup()
        task = self._task
        if task is not None and task is not asyncio.current_task():
            task.cancel()
            try:
                await task
            except (asyncio.CancelledError, Exception):  # noqa: BLE001
                pass

    @property
    def dropped(self) -> int:
        """Streaming frames discarded because the client fell behind."""
        return self._dropped

    @property
    def backlog(self) -> int:
        """Frames currently queued for this connection."""
        return len(self._items)

    def _wakeup(self) -> None:
        """Nudge the writer (cheap; no placeholder frames in the queue)."""
        event = self._wake
        if event is not None:
            event.set()

    # -- producer side (never blocks) -------------------------------------
    def offer(self, message: Dict[str, Any]) -> bool:
        """Enqueue one frame, dropping stream frames when the client lags.

        Returns True when the frame was accepted. Never awaits: the run
        executor calls this on its hot path.
        """
        if self._closed:
            return False
        if str(message.get("type", "")) in DROPPABLE_TYPES:
            if self._buffered_stream >= self._max_buffered:
                self._dropped += 1
                return False
            self._buffered_stream += 1
        self._items.append((message, None))
        self._wakeup()
        return True

    async def reply(self, message: Dict[str, Any]) -> bool:
        """Enqueue a request response and wait until it has been written.

        Responses must keep their arrival order relative to the frames the
        same request triggers, and callers rely on the client having seen the
        answer before the work it started emits events.
        """
        if self._closed:
            return False
        done: "asyncio.Future[bool]" = asyncio.get_running_loop().create_future()
        # A response must not queue behind a full stream backlog: shed the
        # droppable frames ahead of it first.
        if self._buffered_stream >= self._max_buffered // 2:
            self._trim_stream_frames()
        self._items.append((message, done))
        self._wakeup()
        try:
            return await asyncio.wait_for(done, timeout=self._send_timeout)
        except asyncio.TimeoutError:
            return False

    # -- consumer side -----------------------------------------------------
    def _trim_stream_frames(self) -> None:
        """Drop queued streaming frames so a response is not delayed by them."""
        kept: Deque[_Item] = deque()
        while self._items:
            message, done = self._items.popleft()
            if (
                message is not None
                and done is None
                and str(message.get("type", "")) in DROPPABLE_TYPES
            ):
                self._dropped += 1
                if self._buffered_stream > 0:
                    self._buffered_stream -= 1
                continue
            kept.append((message, done))
        self._items = kept

    async def _drain(self) -> None:
        """Write queued frames one at a time until closed."""
        try:
            while True:
                if not self._items:
                    if self._closed:
                        return
                    event = self._wake
                    if event is None:
                        return
                    event.clear()
                    await event.wait()
                    continue

                message, done = self._items.popleft()
                if message is None:
                    return
                self._inflight = done
                if str(message.get("type", "")) in DROPPABLE_TYPES:
                    if self._buffered_stream > 0:
                        self._buffered_stream -= 1
                ok = True
                try:
                    await asyncio.wait_for(
                        self._ws.send_json(message), timeout=self._send_timeout
                    )
                except asyncio.TimeoutError:
                    logger.warning(
                        "WS write timed out after %.0fs; dropping connection",
                        self._send_timeout,
                    )
                    ok = False
                except Exception as e:  # noqa: BLE001 — closed transport, reset
                    logger.debug("WS write failed, closing outbox: %s", e)
                    ok = False
                if done is not None and not done.done():
                    done.set_result(ok)
                self._inflight = None
                if not ok:
                    return
        except asyncio.CancelledError:
            raise
        finally:
            # The writer is the only place that learns the socket is gone, so
            # the connection must leave every client registry from here.
            self._closed = True
            # A frame cancelled mid-write never reached its set_result above;
            # waiting callers must be released rather than time out.
            inflight = self._inflight
            if inflight is not None and not inflight.done():
                inflight.set_result(False)
            self._inflight = None
            for _, waiter in self._items:
                if waiter is not None and not waiter.done():
                    waiter.set_result(False)
            self._items.clear()
            try:
                from boarai.core.api import get_session_api_handler

                get_session_api_handler()._discard_ws_client(self._ws)
            except Exception:  # noqa: BLE001 — teardown must not raise
                pass


def new_outbox(ws: Any) -> WSOutbox:
    """Create and start an outbox for a freshly connected socket."""
    outbox = WSOutbox(ws)
    outbox.start()
    return outbox
