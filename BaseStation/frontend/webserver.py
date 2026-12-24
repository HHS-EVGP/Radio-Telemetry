from flask import Flask, render_template, jsonify, request
from datetime import datetime
import time
import math
import threading
import sqlite3
import pickle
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

RACEINFO_PATH = os.path.join(BASE_DIR, "..", "raceInfo.pkl")
AUTH_CODE_PATH = os.path.join(BASE_DIR, "authCode.txt")

TIMING_INTERVAL = 0.2  # Seconds between timing broadcasts
TELEMETRY_FRESHNESS = 5  # Seconds a car's last timestamp is trusted for lap boundaries
LAP_DEBOUNCE = 5  # Seconds after a lap+ that another lap+ is rejected (two dashboards auto lapping the same crossing)

# gunicorn runs several workers, so race state lives in the pickle file (shared and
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

# Energy and distance of each lap read from the database (in this worker):
# {(car_id, startTs, endTs, complete): energy}, read again when the lap's row count changes
lap_energy_cache = {}
LAP_ENERGY_CACHE_MAX = 1000


## Race state persistence ##
# State is None when no race has been started, otherwise:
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
def load_state():
    if not os.path.exists(RACEINFO_PATH):
        return None
    try:
        with open(RACEINFO_PATH, "rb") as file:
            return pickle.load(file)
    except Exception as e:
        print("Error unpickling race data:", e)
        set_server_error(f"Can't read race state ({os.path.basename(RACEINFO_PATH)}), showing no race: {e}")
        return None


def save_state(state):
    # Write to a temp file then swap it in so a crash never leaves a half written file
    tmp_path = RACEINFO_PATH + ".tmp"
    with open(tmp_path, "wb") as file:
        pickle.dump(state, file)
    os.replace(tmp_path, RACEINFO_PATH)


## Timing helpers ##
def finite_number(value):
    # The value as a float if it's a finite number, otherwise None
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        return None
    return float(value)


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
        return {"laps": None, "lapTime": None, "lastLapTime": None, "fastestLapTime": None, "lastLapAt": None}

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
        "lastLapAt": lap_marks[-1] if lap_marks else None,  # Race seconds, used by the dashboard's lap metrics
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
        "cars": {car_id: car_timing(cars.get(car_id), elapsed) for car_id in CARS},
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
    return {"started_at": now, "ended_at": None, "paused_at": None, "paused_total": 0.0, "cars": cars}, None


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
    # Apply a change to the race state, save it, and broadcast the new timing
    with redis_client.lock(STATE_LOCK, timeout=10, blocking_timeout=10):
        state, error = change(load_state(), time.time())
        if error:
            return state, error
        save_state(state)

    publish_timing(state)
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


def render_page(template):
    # Every page shares the top bar and settings in base.html
    return render_template(template, cars=CARS, late_packet_max=LATE_PACKET_MAX,
                           late_packet_resync=LATE_PACKET_RESYNC, late_packet_resync_step=LATE_PACKET_RESYNC_STEP)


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


def record_telemetry(message):
    # Every worker follows the telemetry, so car_timestamp() works in whichever worker handles a request
    try:
        event = json.loads(message["data"])
        if event.get("type") != "telemetry":
            return

        data = event["data"]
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
                    return

        # late_run is [first, last] car times of the late packets in a row that count up
        latest_telemetry[data["id"]] = {"timestamp": timestamp, "received": time.time(), "late_run": None}
    except (ValueError, KeyError, TypeError):
        pass


def timing_loop():
    pubsub = None
    while True:
        try:
            if pubsub is None:
                pubsub = redis_client.pubsub(ignore_subscribe_messages=True)
                pubsub.subscribe("sse")

            # Track telemetry from station.py until it's time for the next broadcast
            next_tick = time.time() + TIMING_INTERVAL
            while (remaining := next_tick - time.time()) > 0:
                message = pubsub.get_message(timeout=remaining)
                if message:
                    record_telemetry(message)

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
