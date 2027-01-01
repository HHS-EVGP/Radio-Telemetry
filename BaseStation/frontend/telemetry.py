# Follows the cars' live telemetry. Each gunicorn worker keeps its own copy of the cars' newest packets,
# battery estimates, and recent GPS points and acceleration, and loads them from Redis and the database when it starts

import bisect
import json
import os
import redis
import sqlite3
import time

from BaseStation.common import ACCEL_SECONDS, CARS, DB_PATH, MAP_POINTS, R_WARNING, VOC_WARNING
from BaseStation.frontend.database import acceleration_points, battery_estimates, gps_points, open_db_readonly
from BaseStation.frontend.state import finite_number, race_elapsed, redis_client

TELEMETRY_FRESHNESS = 5  # Seconds a car's last timestamp is trusted for lap boundaries

# The battery warning's thresholds (VOC_WARNING and R_WARNING) are in common.py
LOW_COUNT_INTERVAL = 25  # Seconds between low estimates that count, so a brief dip isn't a warning
LOW_COUNT_WARNING = 2  # Low estimates in a row that give the warning, fewer is "watch"

# Each car's newest live packet, in Redis so a dashboard opened while a car is quiet shows
# the same readings as the ones already open (/api/latest)
LATEST_PACKET_KEY = "latest_packet:"  # Followed by the car id
LATEST_PACKET_TTL = 4 * 3600  # Seconds a packet is kept after the car was last heard from

# Latest live telemetry seen per car (in this worker): {car_id: {"timestamp", "received"}}
latest_telemetry = {}

# What this worker last saved to LATEST_PACKET_KEY per car: {"packet", "received": server time the
# packet arrived, "heard": server time any packet arrived (late ones too), "raceStartedAt",
# "raceSeconds": race time the packet arrived, "wattHrs": the last energy total that came through}
latest_packets = {}

# Recent GPS points per car (in this worker), [x, y, current, speed, car timestamp] in time order.
# Late packets are filled in where they belong. Loaded from the database when the worker starts
map_points = {car_id: [] for car_id in CARS}

# Recent acceleration per car (in this worker), [car timestamp, x, y, z] in time order, for the last
# ACCEL_SECONDS. Kept the same way as map_points, but a GPS fix isn't needed
accel_points = {car_id: [] for car_id in CARS}

# Latest battery estimate per car (in this worker), from live packets. lowCount is how many
# estimates in a row were low, counted at most once per LOW_COUNT_INTERVAL. countedAt is the car
# time of the last one counted. It isn't reset by races, only by a healthy estimate
battery = {car_id: {"voc": None, "r": None, "lowCount": 0, "countedAt": None} for car_id in CARS}


## Newest packets ##
def record_latest(data):
    # Keep the car's newest packet, so car_timestamp() works in whichever worker handles a request.
    # Returns True if the packet is live (not a late one from the car's backlog)
    # The car marks the late packets
    if data.get("late"):
        return False
    latest_telemetry[data["id"]] = {"timestamp": data.get("timestamp"), "received": time.time()}
    return True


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


def save_latest_packet(data, live, state):
    # Save the car's newest live packet for /api/latest. A late packet only updates when the car was last heard
    now = time.time()
    car_id = data["id"]
    if live:
        watt_hrs = finite_number(data.get("wattHrs"))
        if watt_hrs is None:
            watt_hrs = latest_packets.get(car_id, {}).get("wattHrs")
        latest_packets[car_id] = {
            "packet": data, "received": now,
            "raceStartedAt": state["started_at"] if state else None,
            "raceSeconds": race_elapsed(state, now) if state else None,
            "wattHrs": watt_hrs,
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


## Battery ##
def update_battery(car_id, voc, r, timestamp):
    # The car sends its latest estimate in every packet, and it changes with almost every packet
    # while driving. Low estimates count up over time, a healthy one starts the count over
    batt = battery[car_id]
    if voc == batt["voc"] and r == batt["r"]:
        return
    batt.update(voc=voc, r=r)
    if voc >= VOC_WARNING and r <= R_WARNING:
        batt.update(lowCount=0, countedAt=None)
    elif batt["countedAt"] is None or abs(timestamp - batt["countedAt"]) >= LOW_COUNT_INTERVAL:
        batt.update(lowCount=batt["lowCount"] + 1, countedAt=timestamp)


def record_battery(data):
    voc = finite_number(data.get("restVoltage"))
    r = finite_number(data.get("resistance"))
    timestamp = finite_number(data.get("timestamp"))
    if data["id"] in battery and None not in (voc, r, timestamp):
        update_battery(data["id"], voc, r, timestamp)


def battery_status(car_id):
    # "warning", "watch", or "healthy", or None before the car's first estimate
    batt = battery[car_id]
    if batt["voc"] is None:
        return None
    if batt["lowCount"] >= LOW_COUNT_WARNING:
        return "warning"
    return "watch" if batt["lowCount"] else "healthy"


## Map points ##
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


## Acceleration ##
def accel_time(point):
    return point[0]


def add_accel_point(data, live):
    # Add a packet's acceleration to accel_points (late packets too, where they belong)
    points = accel_points.get(data["id"])
    timestamp = finite_number(data.get("timestamp"))
    if points is None or timestamp is None:
        return

    index = bisect.bisect_left(points, timestamp, key=accel_time)
    if live:
        # A live packet is the newest, so anything after it is from before the car's clock was corrected
        del points[index:]
    elif index < len(points) and points[index][0] == timestamp:
        return  # Already have it
    points.insert(index, [timestamp] + [finite_number(data.get(field)) for field in ("accelX", "accelY", "accelZ")])
    del points[:bisect.bisect_left(points, points[-1][0] - ACCEL_SECONDS, key=accel_time)]


## Loading when a worker starts ##
def seed_latest_packets():
    # A worker that starts (or restarts) knows the cars' newest packets, so car_timestamp()
    # and /api/latest work before the next live packet arrives
    for car_id in CARS:
        latest = load_latest_packet(car_id)
        if latest and car_id not in latest_telemetry:
            latest_packets[car_id] = latest
            latest_telemetry[car_id] = {"timestamp": latest["packet"].get("timestamp"),
                                        "received": latest["received"]}


def seed_from_database():
    # A worker that starts (or restarts) picks up the cars' last battery estimates, GPS points, and
    # acceleration from the database, so the battery warning, maps, and graphs carry on where they were
    if not os.path.exists(DB_PATH):
        return
    try:
        con = open_db_readonly()
    except sqlite3.Error as e:
        print("Error opening the database to load the battery estimates, map, and acceleration:", e)
        return

    try:
        for car_id in CARS:
            try:
                for voc, r, timestamp in battery_estimates(con, car_id):
                    update_battery(car_id, voc, r, timestamp)
                map_points[car_id] = gps_points(con, car_id, MAP_POINTS)
            except sqlite3.Error as e:
                print(f"Error loading the battery estimates and map for {car_id}:", e)
            # Separate, since a database from before these columns existed can still fill in the map
            try:
                accel_points[car_id] = acceleration_points(con, car_id, ACCEL_SECONDS)
            except sqlite3.Error as e:
                print(f"Error loading the acceleration for {car_id}:", e)
    finally:
        con.close()
