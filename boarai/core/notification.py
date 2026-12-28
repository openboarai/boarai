"""Transport-independent discovery and delivery. Never accept ad hoc addresses."""

import asyncio
import hashlib
import json
import re

from .extension.channel.host import get_channel_host

DISCOVERY_TIMEOUT = 5
_background_lookups = set()


async def _query(adapter):
    """Bound discovery even if a transport takes time to unwind cancellation."""
    job = asyncio.create_task(adapter.list_notification_targets())
    try:
        done, _ = await asyncio.wait({job}, timeout=DISCOVERY_TIMEOUT)
        if not done:
            raise asyncio.TimeoutError
        if job.cancelled():
            raise RuntimeError("Channel lookup cancelled")
        return job.result()
    finally:
        if not job.done():
            _background_lookups.add(job)
            job.add_done_callback(_finish_lookup)
            job.cancel()


def _finish_lookup(job):
    _background_lookups.discard(job)
    if not job.cancelled():
        job.exception()


def _valid(value):
    return isinstance(value, str) and 0 < len(value) <= 256 and value.strip() == value and value.isprintable()


def _identity(owner, ctx):
    account = ctx.adapter.notification_account
    if not _valid(account):
        return None
    return hashlib.sha256(json.dumps([owner, ctx.source_id, account]).encode()).hexdigest()[:24]


async def _discover(source, owner, ctx, session_id=None):
    """Keep channel availability distinct from the list of authorized recipients."""
    from .extension.source_registry import get_source_registry

    name = get_source_registry().get(source) or source
    channel = {"source_id": source, "channel_name": name, "status": "error"}
    try:
        hint = ctx.adapter.notification_name
        if _valid(hint):
            channel["channel_name"] = hint
        if not ctx.supports_notifications:
            channel["status"] = "unsupported"
            return channel, []
        binding = _identity(owner, ctx)
        if not binding:
            channel["status"] = "unconfigured"
            return channel, []
        items = await _query(ctx.adapter)
        if binding != _identity(owner, ctx) or get_channel_host().notification_contexts().get(source) != (owner, ctx):
            return channel, []
        if not isinstance(items, (list, tuple)):
            return channel, []
        targets = {}
        ambiguous = set()
        for item in items:
            target_id = item.get("id") if isinstance(item, dict) else None
            if not _valid(target_id) or target_id in ambiguous:
                continue
            if target_id in targets:
                # Two labels for the same address are unsafe to present as one.
                if targets[target_id]["target_name"] != (item.get("name") or target_id):
                    ambiguous.add(target_id)
                    del targets[target_id]
                continue
            label = item.get("name")
            targets[target_id] = dict(source_id=source, target_id=target_id, binding=binding,
                                      target_name=label if _valid(label) else target_id,
                                      channel_name=channel["channel_name"],
                                      current=bool(session_id and ctx.session_id_for(target_id) == session_id))
        if len(targets) != len(items):
            channel["status"] = "partial" if targets else "error"
        else:
            channel["status"] = "ready" if targets else "empty"
        return channel, list(targets.values())
    except asyncio.TimeoutError:
        channel["status"] = "timeout"
    except Exception:
        # Never expose transport exceptions (which can contain credentials).
        pass
    return channel, []


async def inventory(session_id=None, *, sessions=None, sources=None):
    """One adapter query per refresh. The flat targets array stays backward compatible."""
    entries = get_channel_host().notification_contexts()
    lookup = {source: entry for source, entry in entries.items()
              if _valid(source) and (sources is None or source in sources)}
    groups = await asyncio.gather(*(_discover(source, *entry, session_id)
                                    for source, entry in lookup.items()))
    eligible = {c["source_id"] for c, _ in groups if c["status"] in ("empty", "ready", "partial")}
    if sessions is not None and eligible:
        # Only annotate authorized IDs. A saved chat alone proves neither account
        # ownership nor that the transport can send to that recipient today.
        try:
            recent = await asyncio.wait_for(sessions.notification_history(eligible), 2)
        except Exception:
            recent = {}
        for channel, targets in groups:
            source = channel["source_id"]
            history = recent.get(source, {})
            if channel["status"] in ("empty", "ready", "partial") and history:
                channel["has_history"] = True
                ctx = entries[source][1]
                for target in targets:
                    stamp = history.get(ctx.session_id_for(target["target_id"]))
                    if stamp:
                        target["recent"] = True
                targets.sort(key=lambda t: history.get(ctx.session_id_for(t["target_id"]), ""), reverse=True)
    channels, all_targets = [], []
    live = get_channel_host().notification_contexts()
    for channel, targets in groups:
        source = channel["source_id"]
        owner, ctx = entries[source]
        try:
            # A slow sibling may have yielded across a logout or hot reload.
            if live.get(source) != entries[source] or (
                    targets and _identity(owner, ctx) != targets[0]["binding"]):
                channel["status"], targets = "error", []
        except Exception:
            channel["status"], targets = "error", []
        channels.append(channel)
        all_targets.extend(targets)
    return {"channels": channels, "targets": all_targets}


async def destinations(session_id=None):
    return (await inventory(session_id))["targets"]


def key(target):
    return tuple(target.get(k) for k in ("source_id", "target_id", "binding"))


async def validate(config):
    if config is None:
        return None
    if not isinstance(config, dict) or type(config.get("enabled", True)) is not bool:
        raise ValueError("Expected notification settings")
    if config.get("enabled") is False:
        return None
    events = config.get("events", ["completed", "failed"])
    mode = config.get("content_mode", "summary")
    selected = config.get("targets")
    if not isinstance(events, list) or not events or any(
            e not in ("completed", "failed", "cancelled") for e in events):
        raise ValueError("Invalid notification events")
    if mode not in ("status", "summary", "full"):
        raise ValueError("Invalid notification content mode")
    if not isinstance(selected, list) or not 1 <= len(selected) <= 20:
        raise ValueError("Select 1–20 notification targets")
    if not all(isinstance(t, dict) and all(map(_valid, key(t))) for t in selected):
        raise ValueError("Invalid notification target")
    live = await inventory(sources={t["source_id"] for t in selected})
    available = {key(item): item for item in live["targets"]}
    targets = {}
    for raw in selected:
        if key(raw) not in available:
            raise ValueError("Notification target unavailable or account changed. Refresh and select again.")
        item = available[key(raw)]
        targets[key(item)] = {k: v for k, v in item.items() if k != "current"}
    return dict(enabled=True, events=list(dict.fromkeys(events)), content_mode=mode, targets=list(targets.values()))


async def deliver(target, text, *, allowed=None):
    """Check the live allowlist and account again immediately before sending."""
    source = target["source_id"]
    entry = get_channel_host().notification_contexts().get(source)
    if not entry:
        return "unavailable"
    _, authorized = await _discover(source, *entry)
    if not any(key(item) == key(target) for item in authorized):
        return "unavailable"

    async def send():
        owner, ctx = entry
        if allowed is not None and not allowed():
            return "disabled"
        if (get_channel_host().notification_contexts().get(source) != entry or
                _identity(owner, ctx) != target["binding"]):
            return "unavailable"
        result = await ctx.notice(target["target_id"], text, propagate=True)
        return "sent" if result is True else "failed" if result is False else "unknown"

    try:
        return await asyncio.wait_for(send(), 30)
    except Exception:
        # Never retry an ambiguous timeout or partially transmitted message.
        return "unknown"


def redact(text):
    text = str(text or "").split("Traceback (most recent call last):", 1)[0]
    text = re.sub(r"(?i)\b(?:bearer|basic)\s+\S+|(?:sk-|ghp_|github_pat_|pypi-)[\w.-]{8,}", "[redacted]", text)
    return re.sub(r"""(?im)(?:password|secret|token|api[_-]?key|authorization|cookie|密码|密钥)["']?\s*[:=：][^\r\n]*""",
                  "[redacted]", text)
