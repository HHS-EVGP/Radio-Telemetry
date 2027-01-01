# The Flask app that gunicorn runs: the pages, the API, authentication, and the background loop that
# follows the telemetry and broadcasts the timing. The work behind them is split into
#   state.py      the saved race state and auto lap settings, and the errors shared through Redis
#   database.py   everything read from and written to the SQLite database
#   telemetry.py  the cars' newest packets, battery estimates, map points, and acceleration
#   strategy.py   energy projections, and the target speed that fits the energy budget
#   race.py       race control and the timing events
#   autolap.py    marking laps when a car crosses its line
# Each file only imports from the ones above it in this list

import bisect
import hmac
import json
import os
import secrets
import sqlite3
import threading
import time
import uuid

from flask import Flask, render_template, jsonify, request
from flask_sse import sse

from BaseStation.common import BASE_DIR, CARS, PAGE_SETTINGS, REDIS_URL, SSE_CHANNEL
from BaseStation.frontend.autolap import check_auto_lap
from BaseStation.frontend.database import add_lap_energy, database_health, race_laps, read_lap_points
from BaseStation.frontend.race import RACE_ACTIONS, add_lap, build_timing, change_state, publish_timing, remove_lap
from BaseStation.frontend.state import (STATE_LOCK, load_auto_lap, load_data, load_state, publish_auto_lap,
                                        race_status, receiver_status, redis_client, save_data, server_error, set_line,
                                        set_server_error, sync_lines, valid_line)
from BaseStation.frontend.strategy import lap_budget
from BaseStation.frontend.telemetry import (accel_points, add_accel_point, add_map_point, load_latest_packet,
                                            map_points, record_battery, record_latest, save_latest_packet,
                                            seed_from_database, seed_latest_packets)

app = Flask(__name__)

# Configure Redis backend for Flask-SSE
# Telemetry events are triggered by station.py, timing events by race.py
app.config["REDIS_URL"] = REDIS_URL
app.register_blueprint(sse, url_prefix="/stream")

# Every request body is small (an access code or the auto lap settings), so refuse to load big ones
app.config["MAX_CONTENT_LENGTH"] = 64 * 1024

AUTH_CODE_PATH = os.path.join(BASE_DIR, "authCode.txt")

TIMING_INTERVAL = 0.2  # Seconds between timing broadcasts

# Only one gunicorn worker (the "leader") broadcasts timing events
LEADER_KEY = "timing_leader"
LEADER_TTL = 2  # Seconds before another worker takes over from a leader that stopped renewing
WORKER_ID = uuid.uuid4().hex.encode()


## Authentication setup ##
# Race and lap controls require the access code in AUTH_CODE_PATH (gitignored).
# An authenticated browser gets a cookie with a random token, and the tokens are kept in Redis so every
# gunicorn worker sees them. SameSite stops other websites from controlling the race through that browser
AUTHED_TOKENS_KEY = "authed_tokens"
AUTH_COOKIE = "evgp_auth"
AUTH_COOKIE_AGE = 7 * 24 * 3600  # Seconds the browser keeps the cookie (restarting the server also ends it)

# Limits guessing the access code, per client IP
AUTH_ATTEMPTS_KEY = "auth_attempts:"  # Followed by the IP
AUTH_ATTEMPTS_MAX = 10  # Attempts allowed in each AUTH_ATTEMPTS_WINDOW
AUTH_ATTEMPTS_WINDOW = 60  # Seconds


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
    redis_client.delete(AUTHED_TOKENS_KEY)


def is_authed():
    token = request.cookies.get(AUTH_COOKIE)
    return bool(token and redis_client.sismember(AUTHED_TOKENS_KEY, token))


def too_many_attempts():
    # Counts this attempt. The count expires AUTH_ATTEMPTS_WINDOW seconds after the first one
    key = AUTH_ATTEMPTS_KEY + request.remote_addr
    with redis_client.pipeline() as pipe:  # Runs both together, so the count can't be left without an expiry
        pipe.set(key, 0, ex=AUTH_ATTEMPTS_WINDOW, nx=True)
        pipe.incr(key)
        return pipe.execute()[1] > AUTH_ATTEMPTS_MAX


@app.route("/auth", methods=["GET", "POST"])
def auth():
    if request.method == "POST":
        if AUTH_CODE is None:
            return jsonify({"error": "No access code is set on the server", "authed": False}), 503
        if too_many_attempts():
            return jsonify({"error": "Too many attempts, wait a minute and try again", "authed": False}), 429
        if not hmac.compare_digest(request.get_data(), AUTH_CODE.encode()):
            return jsonify({"error": "Incorrect access code", "authed": False}), 401

        token = secrets.token_urlsafe(32)
        redis_client.sadd(AUTHED_TOKENS_KEY, token)
        redis_client.delete(AUTH_ATTEMPTS_KEY + request.remote_addr)
        response = jsonify({"authed": True})
        response.set_cookie(AUTH_COOKIE, token, max_age=AUTH_COOKIE_AGE, httponly=True, samesite="Strict")
        return response
    return jsonify({"authed": is_authed()})


## Race control ##
def respond(change):
    state, error = change_state(change)
    if error:
        return jsonify({"error": error}), 400
    return jsonify(build_timing(state))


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
    return respond(lambda state, now: add_lap(state, now, car_id))


@app.route("/api/autolap")
def auto_lap_settings():
    return jsonify(load_auto_lap())


@app.route("/autolap", methods=["POST"])
def auto_lap_control():
    # Change the auto lap settings. Only the fields sent are changed, and every dashboard gets the result through SSE:
    # {"sync", "syncFrom": car id whose line the others take, "cars": {car_id: {"enabled", "line"}}}
    # While sync is on, a line sent for one car goes to all of them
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
        line_from = []  # Cars whose line the others take if sync is on
        for car_id, car in body_cars.items():
            if car_id not in CARS or not isinstance(car, dict):
                continue
            saved = settings["cars"][car_id]
            if "enabled" in car:
                saved["enabled"] = car["enabled"] is True
            if "line" in car:
                set_line(saved, valid_line(car["line"]), state)
                line_from.append(car_id)
        if body.get("syncFrom") in list(CARS):
            line_from.append(body["syncFrom"])
        if settings["sync"]:
            sync_lines(settings, line_from)
        try:
            save_data(data)
        except OSError as e:
            return jsonify({"error": f"Can't save the auto lap settings: {e}"}), 500

    publish_auto_lap(settings)
    return jsonify(settings)


## Data for the pages ##
@app.route("/api/laps/<car_id>")
def lap_list(car_id):
    # The race's laps with how many points each has (so the laps page can tell which laps changed),
    # their energy and distance (lap_energy), and how that compares to the budget (lap_budget)
    if car_id not in CARS:
        return jsonify({"error": "Invalid car"}), 404
    state = load_state()
    if state is None:
        return jsonify({"status": race_status(state), "startedAt": None, "laps": []})

    laps = race_laps(state, car_id)
    try:
        add_lap_energy(car_id, laps)
    except sqlite3.Error as e:
        return jsonify({"error": f"Can't read the database: {e}"}), 503
    for lap in laps:
        lap.update(lap_budget(lap))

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

    laps = [lap for lap in race_laps(state, car_id) if lap["number"] in wanted]
    try:
        result = read_lap_points(car_id, laps)
    except sqlite3.Error as e:
        return jsonify({"error": f"Can't read the database: {e}"}), 503

    return jsonify({"laps": result})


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


@app.route("/api/accel/<car_id>")
def acceleration(car_id):
    # This worker's recent acceleration for a car, as [timestamp, x, y, z], so a dashboard can
    # fill in what its graph missed
    if car_id not in CARS:
        return jsonify({"error": "Invalid car"}), 404
    return jsonify({"points": accel_points[car_id]})


@app.route("/api/latest")
def latest_readings():
    # Each car's newest live packet, for a dashboard that was just opened or missed events.
    # age is the seconds since the car was last heard from
    now = time.time()
    result = {}
    for car_id in CARS:
        latest = load_latest_packet(car_id)
        if latest:
            result[car_id] = {"packet": latest["packet"], "age": max(0.0, now - latest["heard"])}
    return jsonify(result)


@app.route("/api/diagnostic")
def diagnostic_data():
    return jsonify({
        "receiver": receiver_status(),
        "serverError": server_error(),
        "database": database_health(),
    })


## Pages ##
def render_page(template):
    # Every page shares the top bar and settings in base.html
    return render_template(template, cars=CARS, settings=PAGE_SETTINGS)


@app.route("/")
def dashboard():
    return render_page("dashboard.html")


@app.route("/laps")
def laps_page():
    return render_page("laps.html")


@app.route("/diagnostic")
def diagnostic_page():
    return render_page("diagnostic.html")


## Background loop ##
def is_leader():
    # Claim leadership if nobody holds it, or renew it if we already do
    if redis_client.set(LEADER_KEY, WORKER_ID, nx=True, ex=LEADER_TTL):
        return True
    if redis_client.get(LEADER_KEY) == WORKER_ID:
        redis_client.expire(LEADER_KEY, LEADER_TTL)
        return True
    return False


def record_telemetry(message, saved):
    # Every worker follows the telemetry, so each has the cars' latest timestamps, GPS points, and
    # acceleration. saved is the race state and auto lap settings (load_data)
    try:
        event = json.loads(message["data"])
        if event.get("type") != "telemetry":
            return
        data = event["data"]
        live = record_latest(data)
        if live:
            record_battery(data)
        save_latest_packet(data, live, saved["race"])
        add_accel_point(data, live)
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
                pubsub.subscribe(SSE_CHANNEL)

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
    app.run(threaded=True, debug=True, host="127.0.0.1", port=5000)
