import json
from datetime import UTC, datetime, timedelta
from unittest.mock import patch

import pytest

from offkai_bot.data import attendance_history as history
from offkai_bot.data import event, response


@pytest.fixture
def observations(tmp_path, monkeypatch):
    config = {"RESPONSES_FILE": str(tmp_path / "responses.json"), "EVENTS_FILE": str(tmp_path / "events.json")}
    for module in (history, event, response):
        monkeypatch.setattr(module, "get_config", lambda: config)
    monkeypatch.setattr(history, "_history", None)
    now = datetime.now(UTC)
    event.EVENT_DATA_CACHE = [
        event.Event("Dinner", "", "", "", now, max_capacity=3),
        event.Event("Poll", "", "", "", now, interest_check=True),
        event.Event("Old", "", "", "", now, archived=True),
    ]
    response.RESPONSE_DATA_CACHE = {}
    return tmp_path / "attendance-history.json"


def test_observes_committed_changes_only(observations):
    now = datetime.now(UTC)
    guest = response.Response(123456, "PrivateName", 2, True, True, "Dinner", now)
    waiting = response.WaitlistEntry(987654, "PrivateGuest", 1, True, True, "Dinner", now)
    roster = response.EventData(attendees=[guest], waitlist=[waiting])
    history.record_headcounts()
    assert not observations.exists()
    history.start_history()
    with patch.object(response, "atomic_write_json", side_effect=OSError), pytest.raises(OSError):
        response._commit_event_data("Dinner", roster)
    assert len(json.loads(observations.read_text())["Dinner"]) == 1
    response._commit_event_data("Dinner", roster)
    history.start_history()
    event.persist_event_changes(event.get_event("Dinner"), max_capacity=5)
    data = json.loads(observations.read_text())
    assert list(data) == ["Dinner"]
    assert [(r["confirmed"], r["waiting"], r["capacity"]) for r in data["Dinner"]] == [(0, 0, 3), (3, 2, 3), (3, 2, 5)]
    for row in data["Dinner"]:
        assert set(row) == {"at", "confirmed", "waiting", "capacity"}
        assert datetime.fromisoformat(row["at"]).tzinfo == UTC


def test_backward_clock_step_preserves_order_across_restart(observations):
    history.start_history()
    first = json.loads(observations.read_text())["Dinner"][0]
    with patch.object(history, "datetime", wraps=datetime) as clock:
        clock.now.return_value = datetime.fromisoformat(first["at"]) - timedelta(seconds=1)
        history.start_history()
        event.persist_event_changes(event.get_event("Dinner"), max_capacity=4)
    rows = json.loads(observations.read_text())["Dinner"]
    assert [row["capacity"] for row in rows] == [3, 4]
    assert rows[1]["at"] == first["at"]


def test_optional_history_failure_does_not_fail_registration_or_overwrite_corrupt_file(observations):
    history.start_history()
    with patch.object(history, "atomic_write_json", side_effect=OSError):
        event.persist_event_changes(event.get_event("Dinner"), max_capacity=6)
    assert event.get_event("Dinner").max_capacity == 6
    observations.write_text("broken")
    history.start_history()
    history.record_headcounts()
    assert observations.read_text() == "broken"
