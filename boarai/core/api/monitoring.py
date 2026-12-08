"""
Monitoring API for BoarAi — token & cache statistics.

Endpoints:
    GET /api/monitoring/stats  —  aggregated token/cache statistics
    GET /api/monitoring/session/{id}/usage — per-session totals (sidebar)

Data is sourced exclusively from the global append-only usage ledger
(``<data_dir>/logs/<YYYY-MM-DD>/usage.jsonl``) — one row per LLM turn, so
token history survives session deletion and no merge/dedup is needed.
"""

import asyncio
import logging
from datetime import datetime, timedelta
from typing import Any, Dict, List, Optional, Tuple

from aiohttp import web

from boarai.core.session.usage_ledger import get_usage_ledger

logger = logging.getLogger(__name__)

# Approximate cost per token (Anthropic Claude 3.5 Sonnet pricing)
# Cache write: $3.75 / 1M tokens, Cache read: $0.30 / 1M tokens
CACHE_WRITE_COST_PER_TOKEN = 3.75 / 1_000_000
CACHE_READ_COST_PER_TOKEN = 0.30 / 1_000_000


def _parse_ts_local(ts_raw: Any) -> Optional[datetime]:
    """Parse an ISO timestamp to an AWARE datetime in server-local time."""
    if not ts_raw or not isinstance(ts_raw, str):
        return None
    try:
        ts = datetime.fromisoformat(ts_raw)
    except (ValueError, TypeError):
        return None
    return ts.astimezone()


def _hit_rate(cache_read: int, reported_input: int) -> float:
    """Cache hit rate; reported input (estimates excluded) is the denominator."""
    return round(cache_read / reported_input * 100, 1) if reported_input > 0 else 0.0


# Ledger read cache keyed by file fingerprint (mtime+size across all dated
# ledger files): the JSONL files can grow large, and re-parsing them on every
# stats poll is wasted work when nothing changed. Cached value is the parsed
# entries plus per-day aggregates (day-keyed sums driving the trends).
_LEDGER_CACHE: Dict[str, Any] = {"fp": None, "entries": [], "days": {}}


def invalidate_stats_cache() -> None:
    """Drop cached ledger data (called after clears)."""
    _LEDGER_CACHE["fp"] = None
    _LEDGER_CACHE["entries"] = []
    _LEDGER_CACHE["days"] = {}


async def _load_entries() -> Tuple[List[Dict[str, Any]], Dict[str, Dict[str, int]]]:
    """Load ledger entries + per-day aggregates with fingerprint caching.

    The (re)parse runs in a worker thread — a large multi-day ledger can
    take hundreds of ms to parse and this is polled frequently (dashboard
    HTTP+WS) and read on the compression idle path; blocking the event
    loop here would stall every other request.
    """
    ledger = get_usage_ledger()
    fp = ledger.fingerprint()
    if fp is not None and fp == _LEDGER_CACHE.get("fp"):
        return _LEDGER_CACHE["entries"], _LEDGER_CACHE["days"]

    entries: List[Dict[str, Any]] = []
    days: Dict[str, Dict[str, int]] = {}
    for e in await asyncio.to_thread(ledger._read_sync):
        entries.append(e)
        ts = _parse_ts_local(e.get("ts", ""))
        if ts is None:
            continue
        est = bool(e.get("estimated"))
        inp = e.get("input_tokens", 0) or 0
        day = days.setdefault(
            ts.strftime("%Y-%m-%d"),
            {"input": 0, "read": 0, "created": 0, "requests": 0, "reported": 0},
        )
        day["input"] += inp
        day["read"] += 0 if est else (e.get("cache_read_tokens", 0) or 0)
        day["created"] += 0 if est else (e.get("cache_creation_tokens", 0) or 0)
        day["requests"] += 1
        day["reported"] += 0 if est else inp

    _LEDGER_CACHE["fp"] = fp
    _LEDGER_CACHE["entries"] = entries
    _LEDGER_CACHE["days"] = days
    return entries, days


def _model_provider_map() -> Dict[str, str]:
    """model/short_name -> provider (best effort; ledger carries model only)."""
    model_provider: Dict[str, str] = {}
    try:
        from boarai.core.llm import get_llm_service
        for m in get_llm_service().list_models():
            prov = m.get("provider", "")
            name = m.get("name", "")
            if name and prov:
                model_provider[name] = prov
            short = m.get("short_name", "")
            if short and prov and short not in model_provider:
                model_provider[short] = prov
    except Exception:  # noqa: BLE001
        pass
    return model_provider


def _day_slot(days: Dict[str, Dict[str, int]], key: str) -> Dict[str, int]:
    return days.get(key) or {}


async def _compute_stats(range_key: str = "all") -> Dict[str, Any]:
    """Aggregate cache/token statistics from the global usage ledger."""
    entries, days = await _load_entries()

    # Local-time windows: "today" must mean the USER's today, not UTC's.
    today_start = datetime.now().astimezone().replace(
        hour=0, minute=0, second=0, microsecond=0
    )
    month_start = today_start.replace(day=1)
    if range_key == "today":
        cutoff = today_start
    elif range_key == "7d":
        cutoff = today_start - timedelta(days=6)
    elif range_key == "30d":
        cutoff = today_start - timedelta(days=29)
    else:
        cutoff = None

    model_provider = _model_provider_map()

    total_input = total_completion = total_cache_read = total_cache_created = 0
    reported_input = today_input = today_cache_read = today_completion = 0
    today_reported = today_requests = month_input = month_cache_read = 0
    month_reported = 0
    r_input = r_completion = r_cache_read = r_cache_created = 0
    r_reported = r_requests = 0

    model_stats: Dict[str, Dict] = {}
    session_stats: Dict[str, Dict] = {}
    all_requests: List[Dict] = []
    session_ids: set = set()
    today_active_sessions: set = set()

    for req in entries:
        inp = req.get("input_tokens", 0) or 0
        cr = req.get("cache_read_tokens", 0) or 0
        cc = req.get("cache_creation_tokens", 0) or 0
        comp = req.get("completion_tokens", 0) or 0
        model = req.get("model", "unknown")
        provider = model_provider.get(model) or (
            model.split("/", 1)[0] if "/" in model else "unknown"
        )
        sid = req.get("session_id", "")
        # Estimated rows (relay sent no usage; input is an assembly estimate)
        # carry NO cache facts: they must not dilute any hit-rate numerator
        # or denominator. Their input still counts toward token totals.
        est = bool(req.get("estimated"))
        cr_eff = 0 if est else cr
        cc_eff = 0 if est else cc

        total_input += inp
        total_completion += comp
        total_cache_read += cr_eff
        total_cache_created += cc_eff
        reported_input += 0 if est else inp

        ts = _parse_ts_local(req.get("ts", ""))
        in_range = cutoff is None or (ts is not None and ts >= cutoff)

        if in_range:
            r_input += inp
            r_completion += comp
            r_cache_read += cr_eff
            r_cache_created += cc_eff
            r_requests += 1
            r_reported += 0 if est else inp
            mst = model_stats.setdefault(model, {
                "provider": provider, "requests": 0, "input": 0,
                "completion": 0, "cache_read": 0, "reported_input": 0,
            })
            mst["requests"] += 1
            mst["input"] += inp
            mst["completion"] += comp
            mst["cache_read"] += cr_eff
            mst["reported_input"] += 0 if est else inp
            if sid:
                sst = session_stats.setdefault(sid, {
                    "title": req.get("session_title", "") or "",
                    "requests": 0, "input": 0, "completion": 0,
                    "cache_read": 0, "reported_input": 0,
                })
                sst["requests"] += 1
                sst["input"] += inp
                sst["completion"] += comp
                sst["cache_read"] += cr_eff
                sst["reported_input"] += 0 if est else inp

        if ts is not None:
            if ts >= today_start:
                today_input += inp
                today_cache_read += cr_eff
                today_completion += comp
                today_requests += 1
                today_reported += 0 if est else inp
                if sid:
                    today_active_sessions.add(sid)
            if ts >= month_start:
                month_input += inp
                month_cache_read += cr_eff
                month_reported += 0 if est else inp

        if sid:
            session_ids.add(sid)

        all_requests.append({
            "ts": req.get("ts", ""),
            "day": ts.strftime("%Y-%m-%d") if ts is not None else "",
            "model": model,
            "provider": provider,
            "agent": req.get("agent_name") or "default",
            "session_id": sid,
            "session_title": req.get("session_title", "") or "",
            "turns": int(req.get("turns", 0) or 0),
            "input_tokens": inp,
            "completion_tokens": comp,
            "cache_read_tokens": cr,
            "estimated": est,
            # Per-row hit rate; null = unknown (estimated row), the UI shows
            # a dash instead of a misleading 0%.
            "hit_rate": (
                None if est or inp <= 0 else round(cr / inp * 100, 1)
            ),
        })

    hit_rate = _hit_rate(total_cache_read, reported_input)
    today_hit_rate = _hit_rate(today_cache_read, today_reported)
    month_hit_rate = _hit_rate(month_cache_read, month_reported)

    # Cost savings (avoid double-counting: total_cache_created is already in total_input)
    cost_without_cache = total_input * CACHE_WRITE_COST_PER_TOKEN
    cost_with_cache = (
        total_cache_created * CACHE_WRITE_COST_PER_TOKEN
        + max(0, total_cache_read - total_cache_created) * CACHE_READ_COST_PER_TOKEN
    )
    savings = round(cost_without_cache - cost_with_cache, 4)

    # Per-model & per-provider breakdowns (sorted by input tokens desc)
    per_model = sorted(
        (
            {
                "model": name,
                "provider": st["provider"],
                "requests": st["requests"],
                "input": st["input"],
                "completion": st["completion"],
                "cache_read": st["cache_read"],
                "reported_input": st["reported_input"],
                "hit_rate": _hit_rate(st["cache_read"], st["reported_input"]),
            }
            for name, st in model_stats.items()
        ),
        key=lambda x: x["input"],
        reverse=True,
    )
    prov_agg: Dict[str, Dict] = {}
    for item in per_model:
        p = prov_agg.setdefault(item["provider"], {
            "requests": 0, "input": 0, "completion": 0, "cache_read": 0,
            "reported_input": 0,
        })
        p["requests"] += item["requests"]
        p["input"] += item["input"]
        p["completion"] += item["completion"]
        p["cache_read"] += item["cache_read"]
        p["reported_input"] += item["reported_input"]
    per_provider = sorted(
        (
            {
                "provider": name,
                "requests": st["requests"],
                "input": st["input"],
                "completion": st["completion"],
                "cache_read": st["cache_read"],
                "hit_rate": _hit_rate(st["cache_read"], st["reported_input"]),
            }
            for name, st in prov_agg.items()
        ),
        key=lambda x: x["input"],
        reverse=True,
    )

    # Per-session breakdown (range-filtered, sorted by input desc)
    per_session = sorted(
        (
            {
                "session_id": sid,
                "title": st["title"],
                "requests": st["requests"],
                "input": st["input"],
                "completion": st["completion"],
                "cache_read": st["cache_read"],
                "hit_rate": _hit_rate(st["cache_read"], st["reported_input"]),
            }
            for sid, st in session_stats.items()
        ),
        key=lambda x: x["input"],
        reverse=True,
    )

    # 30-day daily trend & last-6-months trend (local-time anchored)
    now = today_start
    trend_30d = [
        _day_slot(days, (now - timedelta(days=i)).strftime("%Y-%m-%d")).get("input", 0)
        for i in range(29, -1, -1)
    ]
    monthly_acc: Dict[str, Dict[str, int]] = {}
    for e in entries:
        ts = _parse_ts_local(e.get("ts", ""))
        if ts is None:
            continue
        mo = monthly_acc.setdefault(
            ts.strftime("%Y-%m"), {"input": 0, "requests": 0}
        )
        mo["input"] += e.get("input_tokens", 0) or 0
        mo["requests"] += 1
    monthly_list = []
    for i in range(5, -1, -1):
        mm = now.month - i
        yy = now.year
        while mm <= 0:
            mm += 12
            yy -= 1
        key = f"{yy:04d}-{mm:02d}"
        st = monthly_acc.get(key, {"input": 0, "requests": 0})
        monthly_list.append({"key": key, "label": key, **st})

    # Range-window derived metrics (KPI cards follow the selected range)
    range_hit_rate = _hit_rate(r_cache_read, r_reported)
    range_cost_without = r_input * CACHE_WRITE_COST_PER_TOKEN
    range_cost_with = (
        r_cache_created * CACHE_WRITE_COST_PER_TOKEN
        + max(0, r_cache_read - r_cache_created) * CACHE_READ_COST_PER_TOKEN
    )
    range_savings = round(range_cost_without - range_cost_with, 4)

    # 30-day daily hit-rate trend & today hourly hit-rate trend
    cache_trend_30d = []
    for i in range(29, -1, -1):
        d = _day_slot(days, (now - timedelta(days=i)).strftime("%Y-%m-%d"))
        cache_trend_30d.append(_hit_rate(d.get("read", 0), d.get("reported", 0)))
    hourly = [0] * 24
    hourly_read = [0] * 24
    hourly_reported = [0] * 24
    for e in entries:
        ts = _parse_ts_local(e.get("ts", ""))
        if ts is None or ts < today_start:
            continue
        est = bool(e.get("estimated"))
        inp = e.get("input_tokens", 0) or 0
        hourly[ts.hour] += inp
        if not est:
            hourly_read[ts.hour] += e.get("cache_read_tokens", 0) or 0
            hourly_reported[ts.hour] += inp
    trend_today_rate = [_hit_rate(hourly_read[h], hourly_reported[h]) for h in range(24)]

    # Daily activity heatmap series (last 8 weeks, calendar-anchored)
    daily_activity = []
    for i in range(55, -1, -1):
        day = (now - timedelta(days=i)).strftime("%Y-%m-%d")
        d = _day_slot(days, day)
        d_created = d.get("created", 0)
        d_read = d.get("read", 0)
        cost = (
            d_created * CACHE_WRITE_COST_PER_TOKEN
            + max(0, d_read - d_created) * CACHE_READ_COST_PER_TOKEN
        )
        daily_activity.append({
            "date": day,
            "input": d.get("input", 0),
            "requests": d.get("requests", 0),
            "cost_usd": round(cost, 4),
        })

    # Recent requests (last 20)
    recent = sorted(all_requests, key=lambda r: r.get("ts", ""), reverse=True)[:20]

    return {
        "tokens": {
            "total": total_input,
            "today": today_input,
            "hit_rate": hit_rate,
            "today_hit_rate": today_hit_rate,
            "trend": _compute_trend(all_requests),
            "month": month_input,
            "month_hit_rate": month_hit_rate,
            "completion_total": total_completion,
            "today_completion": today_completion,
            "today_requests": today_requests,
            "requests": len(entries),
        },
        "trend_30d": trend_30d,
        "trend_today": hourly,
        "trend_today_rate": trend_today_rate,
        "cache_trend_30d": cache_trend_30d,
        "range": {
            "key": range_key,
            "input": r_input,
            "completion": r_completion,
            "cache_read": r_cache_read,
            "cache_created": r_cache_created,
            "requests": r_requests,
            "hit_rate": range_hit_rate,
            "savings_usd": range_savings,
        },
        "monthly": monthly_list,
        "per_model": per_model,
        "per_provider": per_provider,
        "per_session": per_session,
        "daily_activity": daily_activity,
        "cache": {
            "total_read": total_cache_read,
            "total_created": total_cache_created,
            "hit_rate": hit_rate,
            "trend": _compute_cache_trend(all_requests),
        },
        "sessions": {
            "total": len(session_ids),
            "active": 0,
            "today": len(today_active_sessions),
        },
        "compression": {
            "total_count": 0,
        },
        "savings": {
            "estimated_usd": savings,
            "tokens_saved": total_cache_read,
        },
        "recent_requests": recent,
    }


def _compute_trend(requests: List[Dict]) -> List[int]:
    """Compute token usage trend (last 7 LOCAL days, daily totals)."""
    from collections import defaultdict
    daily = defaultdict(int)
    for r in requests:
        try:
            # Pre-computed local day key (falls back to string slice for
            # legacy callers that only pass raw timestamps).
            day = r.get("day") or r.get("ts", "")[:10]
            if day:
                daily[day] += r.get("input_tokens", 0)
        except Exception:
            pass

    today = datetime.now().astimezone()
    return [
        daily.get((today - timedelta(days=i)).strftime("%Y-%m-%d"), 0)
        for i in range(6, -1, -1)
    ]


def _compute_cache_trend(requests: List[Dict]) -> List[float]:
    """Compute cache hit rate trend (last 7 LOCAL daily averages)."""
    from collections import defaultdict
    daily_input = defaultdict(int)
    daily_read = defaultdict(int)
    for r in requests:
        try:
            if r.get("estimated"):
                continue  # no cache facts; would drag the rate toward 0
            day = r.get("day") or r.get("ts", "")[:10]
            if day:
                daily_input[day] += r.get("input_tokens", 0)
                daily_read[day] += r.get("cache_read_tokens", 0)
        except Exception:
            pass

    today = datetime.now().astimezone()
    return [
        _hit_rate(
            daily_read.get((today - timedelta(days=i)).strftime("%Y-%m-%d"), 0),
            daily_input.get((today - timedelta(days=i)).strftime("%Y-%m-%d"), 0),
        )
        for i in range(6, -1, -1)
    ]


async def compute_session_usage(session_id: str) -> Dict[str, Any]:
    """Per-session usage totals from the ledger (sidebar cache stats).

    ``context_usage`` = the latest row's prompt size (current context
    footprint); estimated rows still update it so the context bar tracks
    reality when the relay reports no usage.
    """
    entries, _days = await _load_entries()
    totals: Dict[str, Any] = {
        "input": 0, "output": 0, "cache_read": 0, "cache_creation": 0,
        "api_calls": 0, "context_usage": 0, "estimated_rows": 0, "model": "",
    }
    for e in entries:
        if e.get("session_id") != session_id:
            continue
        est = bool(e.get("estimated"))
        inp = e.get("input_tokens", 0) or 0
        totals["input"] += inp
        totals["output"] += e.get("completion_tokens", 0) or 0
        totals["cache_read"] += 0 if est else (e.get("cache_read_tokens", 0) or 0)
        totals["cache_creation"] += 0 if est else (
            e.get("cache_creation_tokens", 0) or 0
        )
        totals["api_calls"] += int(e.get("turns", 0) or 1)
        if est:
            totals["estimated_rows"] += 1
        if e.get("context_tokens"):
            totals["context_usage"] = e["context_tokens"]
        if not totals["model"] and e.get("model"):
            totals["model"] = e["model"]
    # Sidebar hit rate follows the same convention as the stats page: the
    # denominator is reported input only (estimated rows never dilute it).
    reported = totals["input"] - sum(
        e.get("input_tokens", 0) or 0
        for e in entries
        if e.get("session_id") == session_id and e.get("estimated")
    )
    totals["hit_rate"] = _hit_rate(totals["cache_read"], reported)
    return totals


# ==================== API Handlers ====================


async def handle_monitoring_clear(request: web.Request) -> web.Response:
    """POST /api/monitoring/stats/clear — wipe token/cache usage history."""
    try:
        await get_usage_ledger().clear()
        invalidate_stats_cache()
        return web.json_response({"success": True, "data": {"cleared": True}})
    except Exception as e:
        logger.error(f"Failed to clear monitoring stats: {e}")
        return web.json_response(
            {"success": False, "error": {"message": str(e)}},
            status=500,
        )


async def handle_monitoring_stats(request: web.Request) -> web.Response:
    """GET /api/monitoring/stats — aggregated token & cache statistics."""
    try:
        range_key = request.query.get("range", "all")
        if range_key not in ("today", "7d", "30d", "all"):
            range_key = "all"
        stats = await _compute_stats(range_key)
        return web.json_response({"success": True, "data": stats})
    except Exception as e:
        logger.error(f"Failed to compute monitoring stats: {e}")
        return web.json_response(
            {"success": False, "error": {"message": str(e)}},
            status=500,
        )


async def handle_session_usage(request: web.Request) -> web.Response:
    """GET /api/monitoring/session/{id}/usage — per-session usage totals."""
    try:
        session_id = request.match_info["session_id"]
        usage = await compute_session_usage(session_id)
        return web.json_response({"success": True, "data": usage})
    except Exception as e:
        logger.error(f"Failed to compute session usage: {e}")
        return web.json_response(
            {"success": False, "error": {"message": str(e)}},
            status=500,
        )
