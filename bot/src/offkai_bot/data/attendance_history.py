"""Optional, best-effort headcount observations for organizer reports."""

import json
import logging
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from offkai_bot.config import get_config
from offkai_bot.data.atomic import atomic_write_json

_log = logging.getLogger(__name__)
_history: dict[str, list[dict[str, Any]]] | None = None


def _path() -> Path:
    return Path(get_config()["RESPONSES_FILE"]).with_name("attendance-history.json")


def start_history() -> None:
    """Start only after both caches load. Never replace an unreadable history."""
    global _history
    _history = None
    try:
        path = _path()
        data = json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}
        if not isinstance(data, dict) or any(
            not isinstance(rows, list) or any(not isinstance(row, dict) for row in rows) for rows in data.values()
        ):
            raise ValueError("Invalid attendance history")
        _history = data
        record_headcounts()
    except Exception:
        _log.exception("Attendance history unavailable. Registration is unaffected.")


def record_headcounts(event_name: str | None = None) -> None:
    """Observe published caches after successful writes, never during staging."""
    global _history
    if _history is None:
        return
    try:
        from offkai_bot.data.event import EVENT_DATA_CACHE
        from offkai_bot.data.response import RESPONSE_DATA_CACHE

        if EVENT_DATA_CACHE is None or RESPONSE_DATA_CACHE is None:
            return
        staged = _history.copy()
        now = datetime.now(UTC)
        changed = False
        for event in EVENT_DATA_CACHE:
            name = event.event_name
            if event.archived or event.interest_check or (event_name is not None and name != event_name):
                continue
            roster = RESPONSE_DATA_CACHE.get(name)
            counts = {
                "confirmed": sum(1 + a.extra_people for a in roster["attendees"]) if roster else 0,
                "waiting": sum(1 + a.extra_people for a in roster["waitlist"]) if roster else 0,
                "capacity": event.max_capacity,
            }
            rows = staged.get(name, [])
            if rows and all(rows[-1].get(key) == value for key, value in counts.items()):
                continue
            # Keep each event in commit order even if the system clock steps back.
            at = max(now, datetime.fromisoformat(rows[-1]["at"])) if rows else now
            staged[name] = [*rows, {"at": at.isoformat(), **counts}]
            changed = True
        if changed:
            atomic_write_json(str(_path()), staged, ensure_ascii=False)
            _history = staged
    except Exception:
        # The registration has already committed. Do not fail or retry it.
        _log.exception("Unable to record attendance history.")
