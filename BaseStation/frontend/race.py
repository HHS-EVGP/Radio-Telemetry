# Race control (start, stop, pause, resume, and adding or removing laps), and the timing events
# that send the race clock, laps, and warnings to the dashboards

import json
import time
from datetime import datetime

from BaseStation.common import CARS, SSE_CHANNEL
from BaseStation.frontend.database import lap_metrics, sync_db_laps
from BaseStation.frontend.state import (STATE_LOCK, claim_auto_lap_lines, finite_number, load_data, publish_auto_lap,
                                        race_active, race_elapsed, race_status, receiver_status, redis_client,
                                        save_data, server_error)
from BaseStation.frontend.strategy import race_strategy
from BaseStation.frontend.telemetry import battery_status, car_timestamp, latest_packets

LAP_DEBOUNCE = 5  # Seconds after a lap+ that another lap+ is rejected (both workers auto lapping the same crossing)


## Timing events ##
def car_timing(car_state, elapsed):
    if car_state is None:
        return {"laps": None, "lapSeconds": None, "lastLapSeconds": None, "fastestLapSeconds": None,
                "startTs": None, "lapStartTs": None}

    # Race time at the end of each completed lap. Each lap time is the
    # difference from the previous mark (the first lap starts at 0)
    lap_marks = [lap["race_time"] for lap in car_state["laps"]]
    lap_times = [end - start for start, end in zip([0.0] + lap_marks, lap_marks)]
    last_mark = lap_marks[-1] if lap_marks else 0.0

    return {
        "laps": len(lap_marks),
        "lapSeconds": elapsed - last_mark,
        "lastLapSeconds": lap_times[-1] if lap_times else None,
        "fastestLapSeconds": min(lap_times) if lap_times else None,
        # Car timestamps where the race and the lap in progress started, for the dashboard's map
        "startTs": car_state["start_ts"],
        "lapStartTs": car_state["laps"][-1]["car_ts"] if car_state["laps"] else car_state["start_ts"],
    }


def car_strategy(state, car_id, metrics):
    # The car's strategy numbers (race_strategy), or None with no race running or no packet from the car during it.
    # metrics is from lap_metrics
    latest = latest_packets.get(car_id)
    if not race_active(state) or latest is None or latest["raceStartedAt"] != state["started_at"]:
        return None
    return race_strategy(latest["raceSeconds"], latest.get("wattHrs"), finite_number(latest["packet"].get("ampHrs")),
                         metrics["lastLap"], metrics["recentLaps"], metrics["lapMiles"])


def car_event(state, car_id, elapsed):
    # One car's part of a timing event
    metrics = lap_metrics(state, car_id)
    return {
        **car_timing(state["cars"].get(car_id) if state else None, elapsed),
        "lastLapVoltage": metrics["lastLap"]["avgVoltage"] if metrics["lastLap"] else None,
        "strategy": car_strategy(state, car_id, metrics),
        "battery": battery_status(car_id),
    }


def build_timing(state):
    elapsed = race_elapsed(state, time.time()) if state else None

    return {
        "sysTime": datetime.now().strftime("%H:%M:%S"),
        "receiver": receiver_status(),
        "serverError": server_error(),
        "status": race_status(state),
        "raceSeconds": elapsed,
        "raceStartedAt": state["started_at"] if state else None,  # Identifies the race
        "cars": {car_id: car_event(state, car_id, elapsed) for car_id in CARS},
    }


def publish_timing(state):
    redis_client.publish(SSE_CHANNEL, json.dumps({
        "type": "timing",
        "data": build_timing(state)
    }))


## Race control ##
# Each change takes (state, now) and returns (new state, error message or None)
def start_race(state, now):
    if race_active(state):
        return state, "Race already started"

    cars = {car_id: {"start_ts": car_timestamp(car_id), "laps": [], "last_plus_at": None} for car_id in CARS}
    state = {"started_at": now, "ended_at": None, "paused_at": None, "paused_total": 0.0, "cars": cars}
    return state, None


def stop_race(state, now):
    if not race_active(state):
        return state, "Race not started"

    if state["paused_at"] is not None:
        state["paused_total"] += now - state["paused_at"]
        state["paused_at"] = None
    state["ended_at"] = now

    for car_id in CARS:
        car_state = state["cars"][car_id]
        car_state["end_ts"] = car_timestamp(car_id)
        sync_db_laps(car_id, car_state, end_ts=car_state["end_ts"])
    return state, None


def pause_race(state, now):
    if race_status(state) != "Running":
        return state, "Race not running"

    state["paused_at"] = now
    return state, None


def resume_race(state, now):
    if race_status(state) != "Paused":
        return state, "Race not paused"

    state["paused_total"] += now - state["paused_at"]
    state["paused_at"] = None
    return state, None


RACE_ACTIONS = {"start": start_race, "stop": stop_race, "pause": pause_race, "resume": resume_race}


def add_lap(state, now, car_id, lap_ts=None):
    # lap_ts is the car timestamp of the line crossing (from auto lap), or None to mark the lap now
    if not race_active(state):
        return state, "Race not started"

    car_state = state["cars"][car_id]
    laps = car_state["laps"]

    # Server time, not race time, so laps still work while paused. A lap- in between
    # clears last_plus_at, so a correction is never rejected
    last_plus_at = car_state.get("last_plus_at")
    if last_plus_at is not None and now - last_plus_at < LAP_DEBOUNCE:
        return state, f"Lap already marked less than {LAP_DEBOUNCE} seconds ago"

    race_time = race_elapsed(state, now)
    car_ts = car_timestamp(car_id)
    if lap_ts is not None:
        # Auto lap from a packet that may have arrived late in a backlog burst,
        # so mark the lap when the car actually crossed the line
        crossed_ago = max(0.0, car_ts - lap_ts)
        race_time = max(0.0, race_time - crossed_ago)
        car_ts = min(car_ts, lap_ts)

        # A late crossing may already have been marked by hand
        prev_race_time = laps[-1]["race_time"] if laps else 0.0
        if race_time - prev_race_time < LAP_DEBOUNCE:
            return state, "Lap already marked at that time"

    # Never put a lap boundary before the previous one, which could
    # happen if the car's clock jumps or we fall back to server time
    prev_ts = laps[-1]["car_ts"] if laps else car_state["start_ts"]
    laps.append({"race_time": race_time, "car_ts": max(car_ts, prev_ts)})
    car_state["last_plus_at"] = now

    sync_db_laps(car_id, car_state)
    return state, None


def remove_lap(state, now, car_id):
    if not race_active(state):
        return state, "Race not started"

    car_state = state["cars"][car_id]
    if not car_state["laps"]:
        return state, "No laps to remove"

    car_state["laps"].pop()
    car_state["last_plus_at"] = None

    sync_db_laps(car_id, car_state)
    return state, None


def change_state(change):
    # Apply a change to the race state, save it, and broadcast the new timing.
    # A new race also claims the auto lap lines, saved with it in the same write
    with redis_client.lock(STATE_LOCK, timeout=10, blocking_timeout=10):
        data = load_data()
        started_at = data["race"]["started_at"] if data["race"] else None
        state, error = change(data["race"], time.time())
        if error:
            return state, error
        data["race"] = state
        auto_lap_changed = state["started_at"] != started_at and claim_auto_lap_lines(state, data["autoLap"])
        save_data(data)

    publish_timing(state)
    if auto_lap_changed:
        publish_auto_lap(data["autoLap"])
    return state, None
