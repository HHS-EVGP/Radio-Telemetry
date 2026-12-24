from flask import Flask, render_template, jsonify, request
from datetime import datetime
import bisect
import time
import math
import threading
import sqlite3
import uuid
import os
import redis
import json

from flask_sse import sse

from BaseStation.common import (BASE_DIR, CARS, DB_PATH, REDIS_URL, RECEIVER_STATUS_KEY,
                                LATE_PACKET_MAX, LATE_PACKET_RESYNC, LATE_PACKET_RESYNC_STEP)

app = Flask(__name__)

# Configure Redis backend for Flask-SSE
# Telemetry events are triggered by station.py, timing events by this file
app.config["REDIS_URL"] = REDIS_URL
app.register_blueprint(sse, url_prefix="/stream")

redis_client = redis.Redis.from_url(REDIS_URL)

STATE_PATH = os.path.join(BASE_DIR, "..", "raceState.json")
AUTH_CODE_PATH = os.path.join(BASE_DIR, "authCode.txt")

TIMING_INTERVAL = 0.2  # Seconds between timing broadcasts
TELEMETRY_FRESHNESS = 5  # Seconds a car's last timestamp is trusted for lap boundaries
LAP_DEBOUNCE = 5  # Seconds after a lap+ that another lap+ is rejected (both workers auto lapping the same crossing)
AUTO_LAP_MIN_SECONDS = 5  # Car seconds after a lap mark before the auto lap line can mark another (stops GPS jitter on the line from double counting)
AUTO_LAP_MAX_GAP = 3  # Seconds between two GPS points before the step between them is too long to trust for a line crossing
MAP_POINTS = 3000  # GPS points kept per car for auto lapping and for dashboards to fill in their maps
LAP_LENGTH_LAPS = 5  # Recent complete laps used to measure the lap length for the dashboard's target lap time
LAP_METRICS_REFRESH = 2  # Seconds the dashboard's lap metrics are reused before reading the database again (late packets can fill laps in)

# Battery collapse warning (gave 7-10 minutes warning in both 2026 races). The car estimates
# restVoltage and resistance from the voltage sag under load every 30 seconds
VOC_WARNING = 47.5  # Volts, estimated open circuit voltage
R_WARNING = 0.14  # Ohms, estimated pack + wiring resistance
BATTERY_SEED_ROWS = 5000  # Newest database rows searched for the last battery estimates when a worker starts

# gunicorn runs several workers, so race state lives in the JSON state file (shared and
# crash-safe), changes are serialized with a Redis lock, and only one worker
# (the "leader") broadcasts timing events
STATE_LOCK = "race_state_lock"
LEADER_KEY = "timing_leader"
LEADER_TTL = 2  # Seconds before another worker takes over from a leader that stopped renewing
WORKER_ID = uuid.uuid4().hex.encode()

# Latest server error for the dashboard, in Redis so every worker's errors are shown.
# Lap sync errors only happen on a lap change, so they stay up for a while
SERVER_ERROR_KEY = "server_error"
SERVER_ERROR_HOLD = 30  # Seconds an error stays on the dashboard after it last happened

# Each car's newest live packet, in Redis so a dashboard opened while a car is quiet shows
# the same readings as the ones already open (/api/latest)
LATEST_PACKET_KEY = "latest_packet:"  # Followed by the car id
LATEST_PACKET_TTL = 4 * 3600  # Seconds a packet is kept after the car was last heard from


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


## Authentication setup ##
# Race and lap controls require the access code in AUTH_CODE_PATH (gitignored).
# Authenticated client IPs are kept in Redis so every gunicorn worker sees them
AUTHED_USERS_KEY = "authed_users"


def load_auth_code():
    try:
        with open(AUTH_CODE_PATH) as file:
            code = file.read().strip()
    except FileNotFoundError:
        code = ""

    if not code:
        print(f"No access code in {AUTH_CODE_PATH}, race control is locked")
        return None
    return code


AUTH_CODE = load_auth_code()

# Clear the authenticated clients when the server restarts. Every gunicorn worker
# runs this, but they share a parent process (the gunicorn master), so only the
# first worker of a new server clears the list. A worker that gunicorn replaces
# mid race has the same parent and leaves the list alone
SERVER_KEY = "server_id"
server_id = str(os.getppid())
if redis_client.set(SERVER_KEY, server_id, get=True) != server_id.encode():
    redis_client.delete(AUTHED_USERS_KEY)

# Latest telemetry seen per car (in this worker): {car_id: {"timestamp", "received"}}
latest_telemetry = {}

# What this worker last saved to LATEST_PACKET_KEY per car: {"packet", "received": server time the
# packet arrived, "heard": server time any packet arrived (late ones too), "raceStartedAt",
# "raceSeconds": race time the packet arrived}
latest_packets = {}

# Recent GPS points per car (in this worker), [x, y, current, speed, car timestamp] in time order.
# Late packets are filled in where they belong. Loaded from the database when the worker starts
map_points = {car_id: [] for car_id in CARS}

# Car timestamp of the last crossing this worker marked a lap for, per car: (race started_at, timestamp)
auto_lap_triggered = {}

# Latest battery estimate per car (in this worker), from live packets. lowCount is how many
# different estimates in a row were low. It isn't reset by races, only by a healthy estimate
battery = {car_id: {"voc": None, "r": None, "lowCount": 0} for car_id in CARS}

# Energy and distance of each lap read from the database (in this worker):
# {(car_id, startTs, endTs, complete): energy}, read again when the lap's row count changes
lap_energy_cache = {}
LAP_ENERGY_CACHE_MAX = 1000

# The dashboard's lap metrics per car (in this worker): (lap bounds, time read, metrics)
lap_metrics_cache = {}


## Saved state ##
# The race and the auto lap settings are saved together in STATE_PATH (gitignored), and only
# changed while holding the Redis lock STATE_LOCK (change_state, auto_lap_control):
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
#   "sync": True if every car's line is kept at the same spot (only used by the dashboard),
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
    redis_client.publish("sse", json.dumps({"type": "autoLap", "data": settings}))


def current_line_race(state):
    # The race a line placed or moved now belongs to. A line placed while no race is running is for the next race
    return state["started_at"] if race_active(state) else None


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


## Timing helpers ##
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


def format_time(seconds):
    if seconds is None:
        return None
    tenths = int(seconds * 10)
    minutes, tenths = divmod(tenths, 600)
    return f"{minutes}:{tenths // 10:02d}.{tenths % 10}"


def car_timestamp(car_id):
    # Use the car's own clock when possible so lap boundaries line up with the
    # timestamps stored in the database. Fall back to server time if the car is quiet
    now = time.time()
    car = latest_telemetry.get(car_id)
    if car is None or car["timestamp"] is None:
        return now

    since_received = now - car["received"]
    if since_received >= TELEMETRY_FRESHNESS:
        return now

    # The newest packet is live (the car sends it first), so add the time since it arrived
    return car["timestamp"] + since_received


def receiver_status():
    # {"error": message or None} from station.py, or None if station.py isn't running
    # (its key expires when it stops refreshing it)
    try:
        raw = redis_client.get(RECEIVER_STATUS_KEY)
        return json.loads(raw) if raw else None
    except (redis.RedisError, ValueError):
        return None


def car_timing(car_state, elapsed):
    if car_state is None:
        return {"laps": None, "lapTime": None, "lastLapTime": None, "fastestLapTime": None,
                "startTs": None, "lapStartTs": None}

    # Race time at the end of each completed lap. Each lap time is the
    # difference from the previous mark (the first lap starts at 0)
    lap_marks = [lap["race_time"] for lap in car_state["laps"]]
    lap_times = [end - start for start, end in zip([0.0] + lap_marks, lap_marks)]
    last_mark = lap_marks[-1] if lap_marks else 0.0

    return {
        "laps": len(lap_marks),
        "lapTime": format_time(elapsed - last_mark),
        "lastLapTime": format_time(lap_times[-1]) if lap_times else None,
        "fastestLapTime": format_time(min(lap_times)) if lap_times else None,
        # Car timestamps where the race and the lap in progress started, for the dashboard's map
        "startTs": car_state["start_ts"],
        "lapStartTs": car_state["laps"][-1]["car_ts"] if car_state["laps"] else car_state["start_ts"],
    }


def build_timing(state):
    elapsed = race_elapsed(state, time.time()) if state else None
    cars = state["cars"] if state else {}

    return {
        "sysTime": datetime.now().strftime("%H:%M:%S"),
        "receiver": receiver_status(),
        "serverError": server_error(),
        "status": race_status(state),
        "raceTime": format_time(elapsed),
        "raceSeconds": elapsed,  # Unformatted race time, used by the dashboard's pace metrics
        "raceStartedAt": state["started_at"] if state else None,  # Identifies the race
        "cars": {car_id: {**car_timing(cars.get(car_id), elapsed), **lap_metrics(state, car_id),
                          "battery": dict(battery[car_id])}
                 for car_id in CARS},
    }


def publish_timing(state):
    redis_client.publish("sse", json.dumps({
        "type": "timing",
        "data": build_timing(state)
    }))


## Database lap association ##
def sync_db_laps(car_id, car_state, end_ts=None):
    # Rewrite the laps column for this race from the lap boundaries, so lap+ and
    # lap- (corrections) both leave the database consistent. Points in the
    # current lap stay NULL until the next lap change or the end of the race
    if not os.path.exists(DB_PATH):
        print(f"No database at {DB_PATH}, laps not saved for {car_id}")
        set_server_error(f"Laps not saved to the database for {CARS[car_id]['name']}: database file is missing")
        return

    # Car timestamps where each lap starts. Lap n (counting from 0) is every
    # point from bounds[n] up to, but not including, bounds[n + 1]
    bounds = [car_state["start_ts"]] + [lap["car_ts"] for lap in car_state["laps"]]
    current_lap = len(bounds) - 1

    con = sqlite3.connect(DB_PATH, timeout=5)
    try:
        with con:  # One transaction, committed at the end
            for lap, (start, end) in enumerate(zip(bounds, bounds[1:])):
                con.execute(f"UPDATE {car_id} SET laps = ? WHERE timestamp >= ? AND timestamp < ?",
                            [lap, start, end])

            # The lap in progress: cleared (in case a lap- removed its end), or closed off when the race ends
            if end_ts is None:
                con.execute(f"UPDATE {car_id} SET laps = NULL WHERE timestamp >= ?", [bounds[-1]])
            else:
                con.execute(f"UPDATE {car_id} SET laps = ? WHERE timestamp >= ? AND timestamp <= ?",
                            [current_lap, bounds[-1], end_ts])
    except sqlite3.Error as e:
        print(f"Error updating laps in {car_id}:", e)
        set_server_error(f"Laps not saved to the database for {CARS[car_id]['name']}: {e}")
    finally:
        con.close()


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


def respond(change):
    state, error = change_state(change)
    if error:
        return jsonify({"error": error}), 400
    return jsonify(build_timing(state))


## Lap analysis and diagnostics data ##
# Columns sent to the laps page for each point, and the decimals they're rounded to (None to leave as is)
LAP_POINT_FIELDS = {
    "timestamp": 3, "fix": None, "gpsX": 1, "gpsY": 1, "speed": 2, "current": 2, "voltage": 2,
    "throttle": 0, "brake": 0, "wattHrs": 3, "distance": 4,
}
DB_RECENT_SECONDS = 60  # Car seconds of rows counted as recent on the diagnostics page


def open_db_readonly():
    # Read only, so a missing database raises sqlite3.Error instead of being created here
    return sqlite3.connect(f"file:{DB_PATH}?mode=ro", uri=True, timeout=5)


def race_end_ts(state, car_state):
    # Car timestamp where the race's last lap ends, or None while the race is running
    if state["ended_at"] is None:
        return None
    if "end_ts" in car_state:
        return car_state["end_ts"]
    # Races stopped before end_ts was saved: the car clock moves with the server clock
    return car_state["start_ts"] + state["ended_at"] - state["started_at"]


def race_laps(state, car_id):
    # Every lap of the race for one car, numbered from 1. Points from start_ts up to (but not
    # including) end_ts are in the lap. The last lap is open (no endTs) while the race runs
    car_state = state["cars"][car_id]
    marks = car_state["laps"]
    starts_ts = [car_state["start_ts"]] + [lap["car_ts"] for lap in marks]
    starts_t = [0.0] + [lap["race_time"] for lap in marks]
    elapsed = race_elapsed(state, time.time())

    laps = []
    for index, (start_ts, start_t) in enumerate(zip(starts_ts, starts_t)):
        closed = index < len(marks)
        laps.append({
            "number": index + 1,
            "startTs": start_ts,
            "endTs": starts_ts[index + 1] if closed else race_end_ts(state, car_state),
            "startT": start_t,  # Race seconds at the start of the lap
            "seconds": (starts_t[index + 1] if closed else elapsed) - start_t,
            "complete": closed,  # Ended by a lap mark, not by the race stopping or still going
        })
    return laps


def lap_range(lap):
    # SQL condition and values for the points in a lap. The race's last lap includes its end
    if lap["endTs"] is None:
        return "timestamp >= ?", [lap["startTs"]]
    end = "<" if lap["complete"] else "<="
    return f"timestamp >= ? AND timestamp {end} ?", [lap["startTs"], lap["endTs"]]


def round_value(value, decimals):
    if decimals is None or not isinstance(value, float):
        return value
    return round(value, decimals)


def total_change(values, max_drop):
    # How much a total from the car (like wattHrs) went up over the values. A drop of more than
    # max_drop from one value to the next is the total starting over (the car restarted), so it's skipped
    change = None
    previous = None
    for value in values:
        if finite_number(value) is None:
            continue
        if previous is not None and previous - value <= max_drop:
            change += value - previous
        elif previous is None:
            change = 0.0
        previous = value
    return change


def lap_energy(con, car_id, lap):
    # A lap's row count, and its energy and distance from the car's totals in the database:
    # {"count", "startWh", "wh", "miles"}. Regen can lower the energy a little, but never 1 Wh between packets
    where, values = lap_range(lap)
    key = (car_id, lap["startTs"], lap["endTs"], lap["complete"])
    count = con.execute(f"SELECT COUNT(*) FROM {car_id} WHERE {where}", values).fetchone()[0]
    cached = lap_energy_cache.get(key)
    if cached and cached["count"] == count:
        return cached

    rows = con.execute(f"SELECT wattHrs, distance FROM {car_id} WHERE {where} ORDER BY timestamp", values).fetchall()
    watt_hrs = [row[0] for row in rows]
    energy = {
        "count": len(rows),
        "startWh": next((value for value in watt_hrs if finite_number(value) is not None), None),
        "wh": total_change(watt_hrs, 1),
        "miles": total_change([row[1] for row in rows], 0.01),
    }
    if len(lap_energy_cache) >= LAP_ENERGY_CACHE_MAX:
        lap_energy_cache.clear()
    lap_energy_cache[key] = energy
    return energy


def lap_metrics(state, car_id):
    # The dashboard's pace numbers from the race's latest complete laps in the database:
    # the last lap ({seconds, wh, miles}, or None) and the typical lap length in miles (the median)
    metrics = {"lastLap": None, "lapMiles": None}
    if state is None or car_id not in state["cars"]:
        return metrics

    complete = [lap for lap in race_laps(state, car_id) if lap["complete"]][-LAP_LENGTH_LAPS:]
    key = (state["started_at"], tuple((lap["startTs"], lap["endTs"]) for lap in complete))
    now = time.time()
    cached = lap_metrics_cache.get(car_id)
    if cached and cached[0] == key and now - cached[1] < LAP_METRICS_REFRESH:
        return cached[2]

    if complete and os.path.exists(DB_PATH):
        try:
            con = open_db_readonly()
            try:
                energies = [lap_energy(con, car_id, lap) for lap in complete]
            finally:
                con.close()
        except sqlite3.Error as e:
            print(f"Error reading lap energy for {car_id}:", e)
            set_server_error(f"Can't read lap energy for {CARS[car_id]['name']} from the database: {e}")
            return metrics

        last = energies[-1]
        if last["wh"] is not None:
            metrics["lastLap"] = {"seconds": complete[-1]["seconds"], "wh": last["wh"], "miles": last["miles"]}
        miles = sorted(energy["miles"] for energy in energies if energy["miles"] is not None and energy["miles"] > 0)
        if miles:
            metrics["lapMiles"] = miles[len(miles) // 2]

    lap_metrics_cache[car_id] = (key, now, metrics)
    return metrics


@app.route("/api/laps/<car_id>")
def lap_list(car_id):
    # The race's laps with how many points each has (so the laps page can tell which laps changed),
    # and their energy and distance (lap_energy)
    if car_id not in CARS:
        return jsonify({"error": "Invalid car"}), 404
    state = load_state()
    if state is None:
        return jsonify({"status": race_status(state), "startedAt": None, "laps": []})

    laps = race_laps(state, car_id)
    try:
        con = open_db_readonly()
        try:
            for lap in laps:
                lap.update(lap_energy(con, car_id, lap))
        finally:
            con.close()
    except sqlite3.Error as e:
        return jsonify({"error": f"Can't read the database: {e}"}), 503

    return jsonify({"status": race_status(state), "startedAt": state["started_at"], "laps": laps})


@app.route("/api/laps/<car_id>/points")
def lap_points(car_id):
    # Points for the laps in ?laps=1,2,3, as {lap number: {field: [values in time order]}}
    if car_id not in CARS:
        return jsonify({"error": "Invalid car"}), 404
    state = load_state()
    if state is None:
        return jsonify({"laps": {}})

    try:
        wanted = {int(number) for number in request.args.get("laps", "").split(",") if number}
    except ValueError:
        return jsonify({"error": "Invalid lap numbers"}), 400

    fields = list(LAP_POINT_FIELDS)
    result = {}
    try:
        con = open_db_readonly()
        try:
            for lap in race_laps(state, car_id):
                if lap["number"] not in wanted:
                    continue
                where, values = lap_range(lap)
                rows = con.execute(f"SELECT {', '.join(fields)} FROM {car_id} WHERE {where} ORDER BY timestamp",
                                   values).fetchall()
                result[lap["number"]] = {field: [round_value(row[index], LAP_POINT_FIELDS[field]) for row in rows]
                                         for index, field in enumerate(fields)}
        finally:
            con.close()
    except sqlite3.Error as e:
        return jsonify({"error": f"Can't read the database: {e}"}), 503

    return jsonify({"laps": result})


def database_health():
    # Size of the database and the rows saved for each car, for the diagnostics page
    if not os.path.exists(DB_PATH):
        return {"exists": False, "error": "Database file is missing", "cars": {}}

    health = {"exists": True, "size": os.path.getsize(DB_PATH), "error": None, "cars": {}}
    try:
        con = open_db_readonly()
    except sqlite3.Error as e:
        health["error"] = f"Can't open the database: {e}"
        return health

    try:
        for car_id in CARS:
            try:
                rows, newest = con.execute(f"SELECT COUNT(*), MAX(timestamp) FROM {car_id}").fetchone()
                recent = 0
                if newest is not None:
                    recent = con.execute(f"SELECT COUNT(*) FROM {car_id} WHERE timestamp > ?",
                                         [newest - DB_RECENT_SECONDS]).fetchone()[0]
                health["cars"][car_id] = {"rows": rows, "newest": newest, "recent": recent, "error": None}
            except sqlite3.Error as e:
                health["cars"][car_id] = {"rows": None, "newest": None, "recent": None, "error": str(e)}
    finally:
        con.close()
    return health


@app.route("/api/diagnostic")
def diagnostic_data():
    return jsonify({
        "receiver": receiver_status(),
        "serverError": server_error(),
        "database": database_health(),
        "dbRecentSeconds": DB_RECENT_SECONDS,
    })


## Routes ##
def is_authed():
    return bool(redis_client.sismember(AUTHED_USERS_KEY, request.remote_addr))


@app.route("/auth", methods=["GET", "POST"])
def auth():
    if request.method == "POST":
        if AUTH_CODE is None:
            return jsonify({"error": "No access code is set on the server", "authed": False}), 503
        if request.get_data(as_text=True) != AUTH_CODE:
            return jsonify({"error": "Incorrect access code", "authed": False}), 401
        redis_client.sadd(AUTHED_USERS_KEY, request.remote_addr)
    return jsonify({"authed": is_authed()})


@app.route("/race/<action>", methods=["POST"])
def race_control(action):
    if not is_authed():
        return jsonify({"error": "Not authenticated"}), 401
    if action not in RACE_ACTIONS:
        return jsonify({"error": "Invalid race action"}), 404
    return respond(RACE_ACTIONS[action])


@app.route("/laps/<car_id>/<delta>", methods=["POST"])
def lap_control(car_id, delta):
    if not is_authed():
        return jsonify({"error": "Not authenticated"}), 401
    if car_id not in CARS:
        return jsonify({"error": "Invalid car"}), 404

    if delta == "minus":
        return respond(lambda state, now: remove_lap(state, now, car_id))
    if delta != "plus":
        return jsonify({"error": "Invalid lap action"}), 404

    # Auto lap sends the car timestamp of the crossing (?timestamp=), lap buttons don't
    lap_ts = request.args.get("timestamp", type=float)
    if lap_ts is not None and not math.isfinite(lap_ts):
        lap_ts = None
    return respond(lambda state, now: add_lap(state, now, car_id, lap_ts))


@app.route("/api/autolap")
def auto_lap_settings():
    return jsonify(load_auto_lap())


@app.route("/autolap", methods=["POST"])
def auto_lap_control():
    # Change the auto lap settings. Only the fields sent are changed, and every dashboard gets the result through SSE
    if not is_authed():
        return jsonify({"error": "Not authenticated"}), 401
    body = request.get_json(silent=True)
    if not isinstance(body, dict):
        return jsonify({"error": "Invalid auto lap settings"}), 400

    with redis_client.lock(STATE_LOCK, timeout=10, blocking_timeout=10):
        data = load_data()
        state = data["race"]
        settings = data["autoLap"]
        if "sync" in body:
            settings["sync"] = body["sync"] is True
        body_cars = body.get("cars") if isinstance(body.get("cars"), dict) else {}
        for car_id, car in body_cars.items():
            if car_id not in CARS or not isinstance(car, dict):
                continue
            saved = settings["cars"][car_id]
            if "enabled" in car:
                saved["enabled"] = car["enabled"] is True
            if "line" in car:
                line = valid_line(car["line"])
                if line != saved["line"]:
                    saved["line"] = line
                    saved["lineRace"] = current_line_race(state) if line else None
        try:
            save_data(data)
        except OSError as e:
            return jsonify({"error": f"Can't save the auto lap settings: {e}"}), 500

    publish_auto_lap(settings)
    return jsonify(settings)


@app.route("/api/track/<car_id>")
def track(car_id):
    # This worker's recent GPS points for a car from car timestamp ?since= on, as
    # [x, y, current, speed, timestamp], so a dashboard can fill in what it missed
    if car_id not in CARS:
        return jsonify({"error": "Invalid car"}), 404
    since = request.args.get("since", type=float)
    points = map_points[car_id]
    start = 0 if since is None else bisect.bisect_left(points, since, key=lambda point: point[4])
    return jsonify({"points": points[start:]})


@app.route("/api/latest")
def latest_readings():
    # Each car's newest live packet, for a dashboard that was just opened or missed events.
    # age is the seconds since the car was last heard from
    now = time.time()
    result = {}
    for car_id in CARS:
        latest = load_latest_packet(car_id)
        if latest:
            result[car_id] = {"packet": latest["packet"], "age": max(0.0, now - latest["heard"]),
                              "raceStartedAt": latest["raceStartedAt"], "raceSeconds": latest["raceSeconds"]}
    return jsonify(result)


def render_page(template):
    # Every page shares the top bar and settings in base.html
    return render_template(template, cars=CARS, late_packet_max=LATE_PACKET_MAX,
                           late_packet_resync=LATE_PACKET_RESYNC, late_packet_resync_step=LATE_PACKET_RESYNC_STEP,
                           voc_warning=VOC_WARNING, r_warning=R_WARNING)


@app.route("/")
def dashboard():
    return render_page("dashboard.html")


@app.route("/laps")
def laps_page():
    return render_page("laps.html")


@app.route("/diagnostic")
def diagnostic_page():
    return render_page("diagnostic.html")


## Periodic timing broadcast ##
def is_leader():
    # Claim leadership if nobody holds it, or renew it if we already do
    if redis_client.set(LEADER_KEY, WORKER_ID, nx=True, ex=LEADER_TTL):
        return True
    if redis_client.get(LEADER_KEY) == WORKER_ID:
        redis_client.expire(LEADER_KEY, LEADER_TTL)
        return True
    return False


def record_latest(data):
    # Keep the car's newest packet, so car_timestamp() works in whichever worker handles a request.
    # Returns True if the packet is live (not a late one from the car's backlog)
    timestamp = data.get("timestamp")
    latest = latest_telemetry.get(data["id"])

    # Packets older than the newest one are from the car's backlog, so they're skipped.
    # Like isLatePacket in strategy.js, late packets that keep counting up are live instead
    if latest and timestamp is not None and latest["timestamp"] is not None:
        behind = latest["timestamp"] - timestamp
        if 0 < behind < LATE_PACKET_MAX:
            run = latest["late_run"]
            if run and run[1] < timestamp <= run[1] + LATE_PACKET_RESYNC_STEP:
                run[1] = timestamp
            else:
                run = latest["late_run"] = [timestamp, timestamp]
            if run[1] - run[0] < LATE_PACKET_RESYNC:
                return False

    # late_run is [first, last] car times of the late packets in a row that count up
    latest_telemetry[data["id"]] = {"timestamp": timestamp, "received": time.time(), "late_run": None}
    return True


def update_battery(car_id, voc, r):
    # The car sends its latest estimate in every packet, and it changes when the car finishes a
    # new 30 second window. Each new low estimate counts up, a healthy one starts the count over
    batt = battery[car_id]
    if voc == batt["voc"] and r == batt["r"]:
        return
    low = voc < VOC_WARNING or r > R_WARNING
    batt.update(voc=voc, r=r, lowCount=batt["lowCount"] + 1 if low else 0)


def record_battery(data):
    voc = finite_number(data.get("restVoltage"))
    r = finite_number(data.get("resistance"))
    if data["id"] in battery and voc is not None and r is not None:
        update_battery(data["id"], voc, r)


def save_latest_packet(data, live, state):
    # Save the car's newest live packet for /api/latest. A late packet only updates when the car was last heard
    now = time.time()
    car_id = data["id"]
    if live:
        latest_packets[car_id] = {
            "packet": data, "received": now,
            "raceStartedAt": state["started_at"] if state else None,
            "raceSeconds": race_elapsed(state, now) if state else None,
        }
    latest = latest_packets.get(car_id)
    if latest is None:
        return
    latest["heard"] = now
    try:
        redis_client.set(LATEST_PACKET_KEY + car_id, json.dumps(latest), ex=LATEST_PACKET_TTL)
    except redis.RedisError as e:
        print("Error saving the latest packet:", e)


def load_latest_packet(car_id):
    raw = redis_client.get(LATEST_PACKET_KEY + car_id)
    return json.loads(raw) if raw else None


def seed_latest_packets():
    # A worker that starts (or restarts) knows the cars' newest packets, so it can tell that
    # packets from a backlog are late
    for car_id in CARS:
        latest = load_latest_packet(car_id)
        if latest and car_id not in latest_telemetry:
            latest_packets[car_id] = latest
            latest_telemetry[car_id] = {"timestamp": latest["packet"].get("timestamp"),
                                        "received": latest["received"], "late_run": None}


def seed_from_database():
    # A worker that starts (or restarts) picks up the cars' last battery estimates and GPS points
    # from the database, so the battery warning and the maps carry on where they were
    if not os.path.exists(DB_PATH):
        return
    try:
        con = open_db_readonly()
    except sqlite3.Error as e:
        print("Error opening the database to load the battery estimates and map:", e)
        return

    try:
        for car_id in CARS:
            try:
                rows = con.execute(f"SELECT restVoltage, resistance FROM {car_id} "
                                   "WHERE restVoltage IS NOT NULL AND resistance IS NOT NULL "
                                   "ORDER BY timestamp DESC LIMIT ?", [BATTERY_SEED_ROWS]).fetchall()
                # The last two different estimates, newest first, are enough to tell the warning
                estimates = []
                for row in rows:
                    if not estimates or row != estimates[-1]:
                        estimates.append(row)
                    if len(estimates) == 2:
                        break
                for voc, r in reversed(estimates):
                    update_battery(car_id, voc, r)

                rows = con.execute(f"SELECT gpsX, gpsY, current, speed, timestamp FROM {car_id} "
                                   "WHERE fix = 1 AND gpsX IS NOT NULL AND gpsY IS NOT NULL "
                                   "ORDER BY timestamp DESC LIMIT ?", [MAP_POINTS]).fetchall()
                # Missing current is drawn as 0 A, like add_map_point does
                map_points[car_id] = [[x, y, current if current is not None else 0.0, speed, timestamp]
                                      for x, y, current, speed, timestamp in reversed(rows)]
            except sqlite3.Error as e:
                print(f"Error loading the battery estimates and map for {car_id}:", e)
    finally:
        con.close()


def point_time(point):
    return point[4]


def add_map_point(data):
    # Add a packet's GPS position to map_points (late packets too, where they belong).
    # Returns the new point, or None without a GPS fix
    points = map_points.get(data["id"])
    x = finite_number(data.get("gpsX"))
    y = finite_number(data.get("gpsY"))
    timestamp = finite_number(data.get("timestamp"))
    if points is None or data.get("fix") is not True or None in (x, y, timestamp):
        return None

    index = bisect.bisect_right(points, timestamp, key=point_time)
    if index > 0 and points[index - 1][4] == timestamp:
        return None  # Already have it
    # Missing current is drawn as 0 A, like the dashboard does
    point = [x, y, finite_number(data.get("current")) or 0.0, finite_number(data.get("speed")), timestamp]
    points.insert(index, point)
    if len(points) > MAP_POINTS:
        points.pop(0)
    return point


def segments_cross(p1, p2, q1, q2):
    # True if segment p1-p2 crosses segment q1-q2. Points are [x, y]
    def side(a, b, c):
        # Which side of the line a-b point c is on: 1, -1, or 0 if it's on the line
        cross = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
        return (cross > 0) - (cross < 0)
    # They cross when each segment's ends are on opposite sides of the other segment
    return side(p1, p2, q1) * side(p1, p2, q2) < 0 and side(q1, q2, p1) * side(q1, q2, p2) < 0


def check_auto_lap(car_id, point, settings):
    # Mark a lap if the GPS steps into or out of a new point cross the car's auto lap line.
    # A late packet's point lands between two older ones, so either step can be new.
    # Every worker checks, and the second lap+ for the same crossing is rejected by add_lap
    auto = settings["cars"].get(car_id)
    if not auto or not auto["enabled"] or not auto["line"]:
        return

    points = map_points[car_id]
    index = bisect.bisect_left(points, point[4], key=point_time)
    if index >= len(points) or points[index] is not point:
        return  # Too old to keep

    before = points[index - 1] if index > 0 else None
    after = points[index + 1] if index + 1 < len(points) else None
    for start, end in [(before, point), (point, after)]:
        if start is None or end is None:
            continue
        # A step across a gap in the data (a blackout that hasn't been filled in yet) cuts
        # across the track, so it can't show where the car went
        if end[4] - start[4] > AUTO_LAP_MAX_GAP:
            continue
        if not segments_cross(start, end, auto["line"][0], auto["line"][1]):
            continue

        state = load_state()
        if race_status(state) != "Running":
            return
        car_state = state["cars"][car_id]
        last_mark = car_state["laps"][-1]["car_ts"] if car_state["laps"] else car_state["start_ts"]
        triggered = auto_lap_triggered.get(car_id)
        if triggered and triggered[0] == state["started_at"]:
            last_mark = max(last_mark, triggered[1])
        crossed_at = end[4]  # When the point after the line was recorded
        if crossed_at - last_mark < AUTO_LAP_MIN_SECONDS:
            continue

        auto_lap_triggered[car_id] = (state["started_at"], crossed_at)
        _, error = change_state(lambda race_state, now: add_lap(race_state, now, car_id, crossed_at))
        if error and not error.startswith("Lap already marked"):
            print(f"Auto lap for {car_id} not marked:", error)
        return


def record_telemetry(message, saved):
    # Every worker follows the telemetry, so each has the cars' latest timestamps and GPS points.
    # saved is the race state and auto lap settings (load_data)
    try:
        event = json.loads(message["data"])
        if event.get("type") != "telemetry":
            return
        data = event["data"]
        live = record_latest(data)
        if live:
            record_battery(data)
        save_latest_packet(data, live, saved["race"])
        point = add_map_point(data)
    except (ValueError, KeyError, TypeError):
        return

    if point is None:
        return
    try:
        check_auto_lap(data["id"], point, saved["autoLap"])
    except Exception as e:
        print("Auto lap error:", e)
        set_server_error(f"Automatic lapping failed for {CARS[data['id']]['name']}: {e}")


def timing_loop():
    seed_from_database()
    pubsub = None
    while True:
        try:
            if pubsub is None:
                seed_latest_packets()
                pubsub = redis_client.pubsub(ignore_subscribe_messages=True)
                pubsub.subscribe("sse")

            # Track telemetry from station.py until it's time for the next broadcast.
            # The race state and auto lap settings are reread each tick, so changes from any worker are picked up
            saved = load_data()
            next_tick = time.time() + TIMING_INTERVAL
            while (remaining := next_tick - time.time()) > 0:
                message = pubsub.get_message(timeout=remaining)
                if message:
                    record_telemetry(message, saved)

            if is_leader():
                publish_timing(load_state())

        except Exception as e:
            print("Timing loop error:", e)
            try:
                if pubsub is not None:
                    pubsub.close()
            except Exception:
                pass
            pubsub = None
            time.sleep(1)


threading.Thread(target=timing_loop, daemon=True).start()

# For local testing without gunicorn
if __name__ == "__main__":
    app.run(threaded=True, debug=True, host="0.0.0.0", port=5000)
