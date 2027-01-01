# The state shared by every gunicorn worker: the race and auto lap settings saved in raceState.json,
# and the receiver and server errors kept in Redis. Also has the helpers that read the race state.
# The other webserver files build on this one, so it doesn't import any of them

import json
import math
import os
import redis

from BaseStation.common import BASE_DIR, CARS, REDIS_URL, RECEIVER_STATUS_KEY, SSE_CHANNEL

redis_client = redis.Redis.from_url(REDIS_URL)

STATE_PATH = os.path.join(BASE_DIR, "..", "raceState.json")

# gunicorn runs several workers, so race state lives in the JSON state file (shared and
# crash-safe), and changes are serialized with a Redis lock
STATE_LOCK = "race_state_lock"

# Latest server error for the dashboard, in Redis so every worker's errors are shown.
# Lap sync errors only happen on a lap change, so they stay up for a while
SERVER_ERROR_KEY = "server_error"
SERVER_ERROR_HOLD = 30  # Seconds an error stays on the dashboard after it last happened


def set_server_error(message):
    try:
        redis_client.set(SERVER_ERROR_KEY, message, ex=SERVER_ERROR_HOLD)
    except redis.RedisError as e:
        print("Error saving server error:", e)


def server_error():
    try:
        raw = redis_client.get(SERVER_ERROR_KEY)
        return raw.decode() if raw else None
    except redis.RedisError:
        return None


def receiver_status():
    # {"error": message or None} from station.py, or None if station.py isn't running
    # (its key expires when it stops refreshing it)
    try:
        raw = redis_client.get(RECEIVER_STATUS_KEY)
        return json.loads(raw) if raw else None
    except (redis.RedisError, ValueError):
        return None


## Saved state ##
# The race and the auto lap settings are saved together in STATE_PATH (gitignored), and only
# changed while holding the Redis lock STATE_LOCK (change_state in race.py, auto_lap_control in
# webserver.py):
# {"race": race state, "autoLap": auto lap settings}
#
# The race state is None when no race has been started, otherwise:
# {
#   "started_at": server time the race started,
#   "ended_at": server time the race was stopped, or None,
#   "paused_at": server time the race was paused, or None,
#   "paused_total": total seconds spent paused,
#   "cars": {car_id: {
#       "start_ts": car timestamp when the race started,
#       "laps": [{"race_time": race time at the lap, "car_ts": car timestamp at the lap}],
#       "last_plus_at": server time of the last lap+, or None if a lap- came after it,
#       "end_ts": car timestamp when the race was stopped (only once it's stopped)
#   }}
# }
#
# The server marks a lap whenever a car crosses its auto lap line, so laps are counted even
# with no dashboard open. The auto lap settings are set from the dashboard:
# {
#   "sync": True if every car's line is kept at the same spot (sync_lines),
#   "cars": {car_id: {
#       "enabled": True if the car is auto lapped,
#       "line": [[x, y], [x, y]] GPS meters of the line's ends, or None,
#       "lineRace": started_at of the race the line was placed in, or None if no race was running
#   }}
# }
RACE_KEYS = ("started_at", "ended_at", "paused_at", "paused_total", "cars")


def default_auto_lap():
    return {"sync": False, "cars": {car_id: {"enabled": False, "line": None, "lineRace": None} for car_id in CARS}}


def finite_number(value):
    # The value as a float if it's a finite number, otherwise None
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        return None
    return float(value)


def valid_line(line):
    # The line as two [x, y] points, or None if it isn't one
    try:
        ends = [[finite_number(x), finite_number(y)] for x, y in line]
    except (TypeError, ValueError):
        return None
    if len(ends) != 2 or None in ends[0] + ends[1]:
        return None
    return ends


def parse_race(race):
    # The saved race state, or None if there's no race or it isn't one
    if race is None:
        return None
    if (isinstance(race, dict) and all(key in race for key in RACE_KEYS) and isinstance(race["cars"], dict)
            and all(isinstance(race["cars"].get(car_id), dict) for car_id in CARS)):
        return race
    set_server_error(f"Invalid race state in {os.path.basename(STATE_PATH)}, showing no race")
    return None


def parse_auto_lap(saved):
    # The saved auto lap settings, with defaults for anything missing or invalid
    settings = default_auto_lap()
    if not isinstance(saved, dict):
        return settings
    settings["sync"] = saved.get("sync") is True
    saved_cars = saved.get("cars") if isinstance(saved.get("cars"), dict) else {}
    for car_id, car in settings["cars"].items():
        saved_car = saved_cars.get(car_id)
        if not isinstance(saved_car, dict):
            continue
        car["enabled"] = saved_car.get("enabled") is True
        car["line"] = valid_line(saved_car.get("line"))
        car["lineRace"] = finite_number(saved_car.get("lineRace")) if car["line"] else None
    return settings


def load_data():
    # {"race", "autoLap"} from STATE_PATH. A missing or unreadable file gives no race and the default auto lap settings
    saved = {}
    try:
        with open(STATE_PATH) as file:
            saved = json.load(file)
    except FileNotFoundError:
        pass
    except (OSError, ValueError) as e:
        print("Error reading the race state:", e)
        set_server_error(f"Can't read the race state ({os.path.basename(STATE_PATH)}), showing no race: {e}")
    if not isinstance(saved, dict):
        saved = {}
    return {"race": parse_race(saved.get("race")), "autoLap": parse_auto_lap(saved.get("autoLap"))}


def save_data(data):
    # Write to a temp file then swap it in so a crash never leaves a half written file
    tmp_path = STATE_PATH + ".tmp"
    with open(tmp_path, "w") as file:
        json.dump({"race": data["race"], "autoLap": data["autoLap"]}, file, indent=1)
    os.replace(tmp_path, STATE_PATH)


def load_state():
    return load_data()["race"]


def load_auto_lap():
    return load_data()["autoLap"]


def publish_auto_lap(settings):
    redis_client.publish(SSE_CHANNEL, json.dumps({"type": "autoLap", "data": settings}))


## Race status ##
def race_status(state):
    if state is None:
        return "Not Started"
    if state["ended_at"] is not None:
        return "Finished"
    if state["paused_at"] is not None:
        return "Paused"
    return "Running"


def race_active(state):
    return race_status(state) in ("Running", "Paused")


def race_elapsed(state, now):
    end = state["ended_at"] or state["paused_at"] or now
    return max(0.0, end - state["started_at"] - state["paused_total"])


## Auto lap lines ##
def current_line_race(state):
    # The race a line placed or moved now belongs to. A line placed while no race is running is for the next race
    return state["started_at"] if race_active(state) else None


def set_line(car, line, state):
    # Give a car's auto lap settings a line (or None). An unchanged line still belongs to the same race
    if line != car["line"]:
        car.update(line=line, lineRace=current_line_race(state) if line else None)


def sync_lines(settings, preferred):
    # Copy one car's line to every other car. It's the first of the preferred car ids that has a line, or any car that does
    cars = settings["cars"]
    source = next((cars[car_id] for car_id in [*preferred, *cars] if cars[car_id]["line"]), None)
    if source is None:
        return
    for car in cars.values():
        car.update(line=source["line"], lineRace=source["lineRace"])


def claim_auto_lap_lines(state, settings):
    # When a race starts, a line placed while no race was running carries into it. A line from an
    # earlier race is cleared (the track may have changed), and auto lapping is turned off until
    # it's placed again. Returns True if the settings changed
    changed = False
    for car in settings["cars"].values():
        if car["line"] is None:
            continue
        if car["lineRace"] is None:
            car["lineRace"] = state["started_at"]
        else:
            car.update(enabled=False, line=None, lineRace=None)
        changed = True
    return changed
