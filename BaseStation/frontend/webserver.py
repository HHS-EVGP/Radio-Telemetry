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

app = Flask(__name__)

# Configure Redis backend for Flask-SSE
# Telemetry events are triggered by station.py, timing events by this file
app.config["REDIS_URL"] = "redis://localhost:6379/0"
app.register_blueprint(sse, url_prefix='/stream')

redis_client = redis.Redis(host='localhost', port=6379, db=0)

REPO_ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..")
DB_PATH = os.path.join(REPO_ROOT, "BaseStation", "EVGPTelemetry.sqlite")
RACEINFO_PATH = os.path.join(REPO_ROOT, "raceInfo.pkl")

CARS = ["blue_445", "red_111"]  # Also the database table names (keep in sync with station.py)
TIMING_INTERVAL = 0.2  # Seconds between timing broadcasts
TELEMETRY_FRESHNESS = 5  # Seconds a car's last timestamp is trusted for lap boundaries
LATE_PACKET_MAX = 600  # Seconds a packet can be behind the newest one and still count as late. Further back means the car's clock jumped (keep in sync with config.js)
LAP_DEBOUNCE = 5  # Seconds after a lap+ that another lap+ is rejected (two dashboards auto lapping the same crossing)
RECEIVER_STATUS_KEY = "receiver_status"  # Written by station.py (keep in sync)

# gunicorn runs several workers, so race state lives in the pickle file (shared and
# crash-safe), changes are serialized with a Redis lock, and only one worker
# (the "leader") broadcasts timing events
STATE_LOCK = "race_state_lock"
LEADER_KEY = "timing_leader"
WORKER_ID = uuid.uuid4().hex.encode()

# Race and lap controls require this access code. Authenticated client IPs are
# kept in Redis so every gunicorn worker sees them
AUTH_CODE = "hhsevgp"  # Make this whatever you like
AUTHED_USERS_KEY = "authed_users"

# Clear the authenticated clients when the server restarts. Every gunicorn worker
# runs this, but they share a parent process (the gunicorn master), so only the
# first worker of a new server clears the list. A worker that gunicorn replaces
# mid race has the same parent and leaves the list alone
SERVER_KEY = "server_id"
server_id = f"{os.getppid()}"
if redis_client.set(SERVER_KEY, server_id, get=True) != server_id.encode():
    redis_client.delete(AUTHED_USERS_KEY)

# Latest telemetry seen per car: {car_id: {"timestamp", "received"}}
latest_telemetry = {}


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
#       "last_plus_at": server time of the last lap+, or None if a lap- came after it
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
        return None


def save_state(state):
    # Write to a temp file then swap it in so a crash never leaves a half written file
    tmp_path = RACEINFO_PATH + ".tmp"
    with open(tmp_path, "wb") as file:
        pickle.dump(state, file)
    os.replace(tmp_path, RACEINFO_PATH)


## Timing helpers ##
def race_status(state):
    if state is None:
        return "Not Started"
    if state["ended_at"] is not None:
        return "Finished"
    if state["paused_at"] is not None:
        return "Paused"
    return "Running"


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
    # The newest packet is live (the car sends it first), so add the time since it arrived
    car = latest_telemetry.get(car_id)
    now = time.time()
    if car and car["timestamp"] is not None and now - car["received"] < TELEMETRY_FRESHNESS:
        return car["timestamp"] + (now - car["received"])
    else:
        return now


def receiver_status():
    # {"error": message or None} from station.py, or None if station.py isn't running
    # (its key expires when it stops refreshing it)
    try:
        raw = redis_client.get(RECEIVER_STATUS_KEY)
        return json.loads(raw) if raw else None
    except (redis.RedisError, ValueError):
        return None


def build_timing(state):
    now = time.time()
    status = race_status(state)
    elapsed = race_elapsed(state, now) if state else None

    timing = {
        "sysTime": datetime.now().strftime("%H:%M:%S"),
        "receiver": receiver_status(),
        "status": status,
        "raceTime": format_time(elapsed),
        "raceSeconds": elapsed,  # Unformatted race time, used by the dashboard's pace metrics
        "raceStartedAt": state["started_at"] if state else None,  # Identifies the race
        "cars": {},
    }

    for car_id in CARS:
        car_info = {
            "laps": None,
            "lapTime": None,
            "lastLapTime": None,
            "fastestLapTime": None,
            "lastLapAt": None,  # Race seconds, used by the dashboard's lap metrics
        }

        if state is not None:
            # Race time at the end of each completed lap. Each lap time is the
            # difference from the previous mark (the first lap starts at 0)
            lap_marks = [lap["race_time"] for lap in state["cars"][car_id]["laps"]]
            lap_times = [b - a for a, b in zip([0.0] + lap_marks, lap_marks)]

            car_info["laps"] = len(lap_marks)
            car_info["lapTime"] = format_time(elapsed - (lap_marks[-1] if lap_marks else 0.0))
            if lap_times:
                car_info["lastLapTime"] = format_time(lap_times[-1])
                car_info["fastestLapTime"] = format_time(min(lap_times))
                car_info["lastLapAt"] = lap_marks[-1]

        timing["cars"][car_id] = car_info

    return timing


def publish_timing(state):
    redis_client.publish('sse', json.dumps({
        "type": "timing",
        "data": build_timing(state)
    }))


## Database lap association ##
def sync_db_laps(car_id, car_state, end_ts=None):
    # Rewrite the laps column for this race from the lap boundaries, so lap+ and
    # lap- (corrections) both leave the database consistent. Points in the
    # current lap stay NULL until the next lap change or the end of the race
    if not os.path.exists(DB_PATH):
        return

    # Car timestamps where each lap starts. Lap n (counting from 0) is every
    # point from bounds[n] up to, but not including, bounds[n + 1]
    bounds = [car_state["start_ts"]] + [lap["car_ts"] for lap in car_state["laps"]]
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
                            [len(bounds) - 1, bounds[-1], end_ts])
    except sqlite3.Error as e:
        print(f"Error updating laps in {car_id}:", e)
    finally:
        con.close()


## Race control ##
def change_state(action, lap_ts=None):
    # Apply a change to the race state. Returns (state, error message or None)
    # action is "start", "stop", "pause", "resume", or "lap:<car_id>:<plus|minus>"
    # lap_ts is the car timestamp of a lap+ (from auto lap), or None to mark it now
    with redis_client.lock(STATE_LOCK, timeout=10, blocking_timeout=10):
        state = load_state()
        status = race_status(state)
        now = time.time()

        if action == "start":
            if status in ("Running", "Paused"):
                return state, "Race already started"
            state = {
                "started_at": now,
                "ended_at": None,
                "paused_at": None,
                "paused_total": 0.0,
                "cars": {car_id: {"start_ts": car_timestamp(car_id), "laps": [], "last_plus_at": None} for car_id in CARS},
            }

        elif action == "stop":
            if status not in ("Running", "Paused"):
                return state, "Race not started"
            if state["paused_at"] is not None:
                state["paused_total"] += now - state["paused_at"]
                state["paused_at"] = None
            state["ended_at"] = now
            for car_id in CARS:
                sync_db_laps(car_id, state["cars"][car_id], end_ts=car_timestamp(car_id))

        elif action == "pause":
            if status != "Running":
                return state, "Race not running"
            state["paused_at"] = now

        elif action == "resume":
            if status != "Paused":
                return state, "Race not paused"
            state["paused_total"] += now - state["paused_at"]
            state["paused_at"] = None

        elif action.startswith("lap"):
            _, car_id, delta = action.split(":")
            if status not in ("Running", "Paused"):
                return state, "Race not started"
            car_state = state["cars"][car_id]

            if delta == "plus":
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
                    race_time = max(0.0, race_time - max(0.0, car_ts - lap_ts))
                    car_ts = min(car_ts, lap_ts)

                    # A late crossing may already have been marked by hand
                    prev_race_time = car_state["laps"][-1]["race_time"] if car_state["laps"] else 0.0
                    if race_time - prev_race_time < LAP_DEBOUNCE:
                        return state, "Lap already marked at that time"

                car_state["last_plus_at"] = now

                # Never put a lap boundary before the previous one, which could
                # happen if the car's clock jumps or we fall back to server time
                prev_ts = car_state["laps"][-1]["car_ts"] if car_state["laps"] else car_state["start_ts"]
                car_state["laps"].append({
                    "race_time": race_time,
                    "car_ts": max(car_ts, prev_ts),
                })
            elif car_state["laps"]:
                car_state["laps"].pop()
                car_state["last_plus_at"] = None
            else:
                return state, "No laps to remove"

            sync_db_laps(car_id, car_state)

        save_state(state)

    publish_timing(state)
    return state, None


def respond(action, lap_ts=None):
    state, error = change_state(action, lap_ts)
    if error:
        return jsonify({"error": error}), 400
    return jsonify(build_timing(state))


## Authentication ##
def is_authed():
    return bool(redis_client.sismember(AUTHED_USERS_KEY, request.remote_addr))


@app.route("/auth", methods=["GET", "POST"])
def auth():
    if request.method == "POST":
        if request.get_data(as_text=True) != AUTH_CODE:
            return jsonify({"error": "Incorrect access code", "authed": False}), 401
        redis_client.sadd(AUTHED_USERS_KEY, request.remote_addr)
    return jsonify({"authed": is_authed()})


@app.route("/race/<action>", methods=["POST"])
def race_control(action):
    if not is_authed():
        return jsonify({"error": "Not authenticated"}), 401
    if action not in ("start", "stop", "pause", "resume"):
        return jsonify({"error": "Invalid race action"}), 404
    return respond(action)


@app.route("/laps/<car_id>/<delta>", methods=["POST"])
def lap_control(car_id, delta):
    if not is_authed():
        return jsonify({"error": "Not authenticated"}), 401
    if car_id not in CARS or delta not in ("plus", "minus"):
        return jsonify({"error": "Invalid lap action"}), 404
    # Auto lap sends the car timestamp of the crossing (?timestamp=), lap buttons don't
    lap_ts = request.args.get("timestamp", type=float)
    if lap_ts is not None and not math.isfinite(lap_ts):
        lap_ts = None
    return respond(f"lap:{car_id}:{delta}", lap_ts)


## Periodic timing broadcast ##
def is_leader():
    # Claim leadership if nobody holds it, or renew it if we already do. The key
    # expires after 2 seconds, so another worker takes over if the leader dies
    if redis_client.set(LEADER_KEY, WORKER_ID, nx=True, ex=2):
        return True
    if redis_client.get(LEADER_KEY) == WORKER_ID:
        redis_client.expire(LEADER_KEY, 2)
        return True
    return False


def record_telemetry(message):
    try:
        event = json.loads(message["data"])
        if event.get("type") != "telemetry":
            return
        data = event["data"]
        timestamp = data.get("timestamp")
        latest = latest_telemetry.get(data["id"])
        # Packets older than the newest one are from the car's backlog, so they're skipped
        if latest and timestamp is not None and latest["timestamp"] is not None:
            behind = latest["timestamp"] - timestamp
            if 0 < behind < LATE_PACKET_MAX:
                return
        latest_telemetry[data["id"]] = {
            "timestamp": timestamp,
            "received": time.time(),
        }
    except (ValueError, KeyError, TypeError):
        pass


def timing_loop():
    pubsub = None
    while True:
        try:
            if pubsub is None:
                pubsub = redis_client.pubsub(ignore_subscribe_messages=True)
                pubsub.subscribe('sse')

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


# Main Dashboard page
@app.route("/")
def dashboard():
    return render_template('dashboard.html')

# Run the app for local testing
if __name__ == '__main__':
    app.run(threaded=True, debug=True, host="0.0.0.0", port=5000)
