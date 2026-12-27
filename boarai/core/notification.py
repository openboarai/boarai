"""Transport-independent discovery and delivery. Never accept ad hoc addresses."""

import asyncio
import hashlib
import json
import re

from .extension.channel.host import get_channel_host


def _valid(value):
    return isinstance(value, str) and 0 < len(value) <= 256 and value.strip() == value and value.isprintable()


def _identity(owner, ctx):
    account = ctx.adapter.notification_account
    if not _valid(account):
        return None
    return hashlib.sha256(json.dumps([owner, ctx.source_id, account]).encode()).hexdigest()[:24]


async def _discover(source, owner, ctx, session_id):
    try:
        binding = _identity(owner, ctx)
        if not binding or not _valid(source):
            return []
        items = await asyncio.wait_for(ctx.adapter.list_notification_targets(), 5)
        if binding != _identity(owner, ctx) or get_channel_host().notification_contexts().get(source) != (owner, ctx):
            return []
        name_hint = ctx.adapter.notification_name
        targets = {}
        for item in items:
            key = item.get("id")
            if not _valid(key) or key in targets:
                continue
            name = item.get("name")
            targets[key] = dict(source_id=source, target_id=key, binding=binding,
                                target_name=name if _valid(name) else key,
                                channel_name=name_hint if _valid(name_hint) else source,
                                current=bool(session_id and ctx.session_id_for(key) == session_id))
        return list(targets.values())
    except Exception:
        # Discovery failure on one transport must not block the others.
        return []


async def destinations(session_id=None):
    groups = await asyncio.gather(*(_discover(source, *entry, session_id)
                                    for source, entry in get_channel_host().notification_contexts().items()))
    return [item for group in groups for item in group]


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
    available = {key(item): item for item in await destinations()}
    targets = {}
    for raw in selected:
        if not isinstance(raw, dict) or not all(map(_valid, key(raw))) or key(raw) not in available:
            raise ValueError("Notification target unavailable or account changed. Refresh and select again.")
        item = available[key(raw)]
        targets[key(item)] = {k: v for k, v in item.items() if k != "current"}
    return dict(enabled=True, events=list(dict.fromkeys(events)), content_mode=mode, targets=list(targets.values()))


async def deliver(target, text, *, allowed=None):
    """Check the live allowlist and account again immediately before sending."""
    source = target["source_id"]
    entry = get_channel_host().notification_contexts().get(source)
    if not entry or not any(key(item) == key(target) for item in await _discover(source, *entry, None)):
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
