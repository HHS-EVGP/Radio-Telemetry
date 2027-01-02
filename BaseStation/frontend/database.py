# Everything the webserver reads from and writes to the SQLite database: the laps column, each lap's
# points, energy, and distance, the data a starting worker loads, and the database's health.
# station.py creates the database and saves the telemetry

import os
import sqlite3
import time

from BaseStation.common import CARS, DB_PATH, RECENT_SECONDS
from BaseStation.frontend.state import finite_number, race_elapsed, set_server_error

LAP_LENGTH_LAPS = 5  # Recent complete laps used to measure the lap length for the dashboard's target lap time
EFFICIENCY_LAPS = 8  # Recent complete laps whose median efficiency sets the coefficient for the wh/mi equation
LAP_METRICS_REFRESH = 2  # Seconds the dashboard's lap metrics are reused before reading the database again (late packets can fill laps in)
BATTERY_SEED_ROWS = 5000  # Newest database rows searched for the last battery estimates when a worker starts

# Columns sent to the laps page for each point, and the decimals they're rounded to (None to leave as is)
LAP_POINT_FIELDS = {
    "timestamp": 3, "fix": None, "gpsX": 1, "gpsY": 1, "speed": 2, "current": 2, "voltage": 2,
    "throttle": 0, "brake": 0, "wattHrs": 3, "distance": 4,
}

# Energy, distance, and average voltage of each lap read from the database (in this worker):
# {(car_id, startTs, endTs, complete): energy}, read again when the lap's row count changes
lap_energy_cache = {}
LAP_ENERGY_CACHE_MAX = 1000

# The dashboard's lap metrics per car (in this worker): (lap bounds, time read, metrics)
lap_metrics_cache = {}


def open_db_readonly():
    # Read only, so a missing database raises sqlite3.Error instead of being created here
    return sqlite3.connect(f"file:{DB_PATH}?mode=ro", uri=True, timeout=5)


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


## Laps ##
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
    # A lap's row count, its energy and distance from the car's totals in the database, and its average voltage:
    # {"count", "startWh", "wh", "miles", "avgVoltage"}. Regen can lower the energy a little, but never 1 Wh between packets
    where, values = lap_range(lap)
    key = (car_id, lap["startTs"], lap["endTs"], lap["complete"])
    count = con.execute(f"SELECT COUNT(*) FROM {car_id} WHERE {where}", values).fetchone()[0]
    cached = lap_energy_cache.get(key)
    if cached and cached["count"] == count:
        return cached

    rows = con.execute(f"SELECT wattHrs, distance, voltage FROM {car_id} WHERE {where} ORDER BY timestamp",
                       values).fetchall()
    watt_hrs = [row[0] for row in rows]
    voltages = [row[2] for row in rows if finite_number(row[2]) is not None]
    energy = {
        "count": len(rows),
        "startWh": next((value for value in watt_hrs if finite_number(value) is not None), None),
        "wh": total_change(watt_hrs, 1),
        "miles": total_change([row[1] for row in rows], 0.01),
        "avgVoltage": sum(voltages) / len(voltages) if voltages else None,
    }
    if len(lap_energy_cache) >= LAP_ENERGY_CACHE_MAX:
        lap_energy_cache.clear()
    lap_energy_cache[key] = energy
    return energy


def lap_metrics(state, car_id):
    # The dashboard's pace numbers from the race's latest complete laps in the database:
    # the last lap ({seconds, wh, miles, avgVoltage}, or None), the last EFFICIENCY_LAPS laps in the same format,
    # and the typical lap length in miles (the median)
    metrics = {"lastLap": None, "recentLaps": [], "lapMiles": None}
    if state is None or car_id not in state["cars"]:
        return metrics

    complete = [lap for lap in race_laps(state, car_id) if lap["complete"]][-max(LAP_LENGTH_LAPS, EFFICIENCY_LAPS):]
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

        laps = [{"seconds": lap["seconds"], "wh": energy["wh"], "miles": energy["miles"],
                 "avgVoltage": energy["avgVoltage"]} for lap, energy in zip(complete, energies)]
        metrics["recentLaps"] = laps[-EFFICIENCY_LAPS:]
        if laps[-1]["wh"] is not None or laps[-1]["avgVoltage"] is not None:
            metrics["lastLap"] = laps[-1]
        miles = sorted(lap["miles"] for lap in laps[-LAP_LENGTH_LAPS:] if lap["miles"] is not None and lap["miles"] > 0)
        if miles:
            metrics["lapMiles"] = miles[len(miles) // 2]

    lap_metrics_cache[car_id] = (key, now, metrics)
    return metrics


def add_lap_energy(car_id, laps):
    # Add the row count, energy, distance, and average voltage (lap_energy) to each of the laps from race_laps
    con = open_db_readonly()
    try:
        for lap in laps:
            lap.update(lap_energy(con, car_id, lap))
    finally:
        con.close()


def read_lap_points(car_id, laps):
    # The points in each of the laps from race_laps, as {lap number: {field: [values in time order]}}
    fields = list(LAP_POINT_FIELDS)
    result = {}
    con = open_db_readonly()
    try:
        for lap in laps:
            where, values = lap_range(lap)
            rows = con.execute(f"SELECT {', '.join(fields)} FROM {car_id} WHERE {where} ORDER BY timestamp",
                               values).fetchall()
            result[lap["number"]] = {field: [round_value(row[index], LAP_POINT_FIELDS[field]) for row in rows]
                                     for index, field in enumerate(fields)}
    finally:
        con.close()
    return result


## Data for a worker that starts ##
def battery_estimates(con, car_id):
    # The car's newest battery estimates, (restVoltage, resistance, timestamp) in time order
    rows = con.execute(f"SELECT restVoltage, resistance, timestamp FROM {car_id} "
                       "WHERE restVoltage IS NOT NULL AND resistance IS NOT NULL AND timestamp IS NOT NULL "
                       "ORDER BY timestamp DESC LIMIT ?", [BATTERY_SEED_ROWS]).fetchall()
    return rows[::-1]


def gps_points(con, car_id, limit):
    # The car's newest GPS points, [x, y, current, speed, timestamp] in time order
    rows = con.execute(f"SELECT gpsX, gpsY, current, speed, timestamp FROM {car_id} "
                       "WHERE fix = 1 AND gpsX IS NOT NULL AND gpsY IS NOT NULL "
                       "ORDER BY timestamp DESC LIMIT ?", [limit]).fetchall()
    # Missing current is drawn as 0 A, like add_map_point does
    return [[x, y, current if current is not None else 0.0, speed, timestamp]
            for x, y, current, speed, timestamp in reversed(rows)]


def acceleration_points(con, car_id, seconds):
    # The car's acceleration over its newest seconds of data, [timestamp, x, y, z] in time order
    rows = con.execute(f"SELECT timestamp, accelX, accelY, accelZ FROM {car_id} "
                       f"WHERE timestamp >= (SELECT MAX(timestamp) FROM {car_id}) - ? "
                       "ORDER BY timestamp", [seconds]).fetchall()
    return [list(row) for row in rows]


## Diagnostics ##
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
                                         [newest - RECENT_SECONDS]).fetchone()[0]
                health["cars"][car_id] = {"rows": rows, "newest": newest, "recent": recent, "error": None}
            except sqlite3.Error as e:
                health["cars"][car_id] = {"rows": None, "newest": None, "recent": None, "error": str(e)}
    finally:
        con.close()
    return health
