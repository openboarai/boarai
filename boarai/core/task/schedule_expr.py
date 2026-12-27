"""Validate and normalize the expressions accepted by the task scheduler."""

import re
from datetime import datetime, timedelta

from croniter import croniter
from .models import TaskSchedule
from .timeutil import parse_iso_datetime, resolve_tz, to_schedule_wall


_INTERVAL = re.compile(r"^(\d+)\s*(s|m|min|h|hr|d|day)s?$", re.I)
_DAILY = re.compile(r"^1d@(\d{1,2}):(\d{1,2})$")
_HOURLY = re.compile(r"^1h@(\d{1,2})$")
_WEEKLY = re.compile(r"^1w@([0-6]):(\d{1,2}):(\d{1,2}):(\d{1,2})$")
_MONTHLY = re.compile(r"^1M@(\d{1,2}):(\d{1,2}):(\d{1,2}):(\d{1,2})$")


def parse_schedule(data) -> TaskSchedule | None:
    if data is None:
        return None
    if not isinstance(data, dict):
        raise ValueError("schedule must be an object")
    zone = data.get("timezone")
    raw = data.get("next_run_at")
    deadline = parse_iso_datetime(raw, timezone=zone)
    if raw and deadline is None:
        raise ValueError("Invalid next_run_at")
    return TaskSchedule(
        type=data.get("type", "once"),
        expression=data.get("expression"), timezone=zone, next_run_at=deadline,
        run_immediately=bool(data.get("run_immediately", False)),
        reschedule_on_failure=bool(data.get("reschedule_on_failure", True)),
        max_consecutive_failures=int(data.get("max_consecutive_failures", 0) or 0),
    )


def interval_delta(expression: str):
    match = _INTERVAL.fullmatch(expression.strip())
    if not match:
        return None
    value, unit = int(match[1]), match[2].lower()
    if value <= 0:
        return None
    seconds = value * {"s": 1, "m": 60, "min": 60, "h": 3600,
                       "hr": 3600, "d": 86400, "day": 86400}[unit]
    return timedelta(seconds=seconds) if seconds <= 10 * 365 * 86400 else None


def cron_expression(expression: str) -> str:
    """Translate older UI wall-clock expressions to croniter's six-field form."""
    expr = expression.strip()
    m = _DAILY.fullmatch(expr)
    if m:
        hour, minute = map(int, m.groups())
        if hour < 24 and minute < 60:
            return f"{minute} {hour} * * *"
    m = _HOURLY.fullmatch(expr)
    if m and int(m[1]) < 60:
        return f"{int(m[1])} * * * *"
    m = _WEEKLY.fullmatch(expr)
    if m:
        day, hour, minute, second = map(int, m.groups())
        if hour < 24 and minute < 60 and second < 60:
            return f"{minute} {hour} * * {day} {second}"
    m = _MONTHLY.fullmatch(expr)
    if m:
        day, hour, minute, second = map(int, m.groups())
        if 1 <= day <= 31 and hour < 24 and minute < 60 and second < 60:
            return f"{minute} {hour} {day} * * {second}"
    if "@" in expr:
        raise ValueError("Invalid periodic expression")
    return expr


def next_cron(expression: str, now: datetime) -> datetime:
    expr = cron_expression(expression)
    if len(expr.split()) not in (5, 6) or not croniter.is_valid(expr):
        raise ValueError("Invalid cron expression")
    return croniter(expr, now).get_next(datetime)


def validate_schedule(schedule) -> None:
    if schedule.timezone is not None and not isinstance(schedule.timezone, str):
        raise ValueError("Schedule timezone must be a string")
    if schedule.expression is not None and not isinstance(schedule.expression, str):
        raise ValueError("Schedule expression must be a string")
    if schedule.timezone and resolve_tz(schedule.timezone) is None and schedule.timezone.lower() != "local":
        raise ValueError("Unknown schedule timezone")
    if schedule.type == "once":
        if schedule.next_run_at is None:
            raise ValueError("Once schedule requires next_run_at")
    elif schedule.type == "interval":
        if not schedule.expression:
            raise ValueError("Interval schedule requires expression")
        if "@" in schedule.expression:
            next_cron(schedule.expression, datetime.now())
        elif interval_delta(schedule.expression) is None:
            raise ValueError("Invalid interval expression")
    elif schedule.type == "cron":
        if not schedule.expression:
            raise ValueError("Cron schedule requires expression")
        next_cron(schedule.expression, datetime.now())
    else:
        raise ValueError("Unknown schedule type")
    if schedule.max_consecutive_failures < 0:
        raise ValueError("max_consecutive_failures must be nonnegative")


def initialize_schedule(schedule, reference: datetime) -> None:
    """Anchor the first deadline at creation/edit, even across a polling boundary."""
    validate_schedule(schedule)
    if schedule.next_run_at is not None:
        if schedule.next_run_at.tzinfo is not None:
            schedule.next_run_at = to_schedule_wall(schedule.next_run_at, schedule.timezone)
        return
    start = to_schedule_wall(reference, schedule.timezone)
    delta = interval_delta(schedule.expression) if schedule.type == "interval" else None
    if schedule.run_immediately:
        schedule.next_run_at = start
    elif delta:
        schedule.next_run_at = start + delta
    else:
        schedule.next_run_at = next_cron(schedule.expression, start)
