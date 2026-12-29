import os
import sqlite3
import time
import json
from datetime import datetime, timezone

import redis
import serial
import serial.tools.list_ports

from common import CARS, DB_PATH, REDIS_URL, RECEIVER_STATUS_KEY

# Telemetry fields stored in the database, in column order (after timestamp)
# These names match the packet fields in the car firmware and the JSON from the receiver
DATA_FIELDS = [
    "ampHrs", "voltage", "current", "speed", "distance",
    "wattHrs", "restVoltage", "resistance",
    "fix", "gpsX", "gpsY",
    "throttle", "brake", "motorTemp", "batt1", "batt2", "batt3", "batt4",
    "ambientTemp", "roll", "pitch", "heading", "altitude",
    "accelX", "accelY", "accelZ",
    "late",
]

# The receiver's USB to UART bridge chip shows up with one of these in its port description
RECEIVER_USB_CHIPS = ("CP210", "CH340")

# Receiver status for the dashboard, read by the webserver and sent with the timing events
# The key expires if station.py stops refreshing it, so the dashboard can tell it isn't running
STATUS_TTL = 5  # Seconds the status lasts without a refresh
STATUS_INTERVAL = 1  # Seconds between refreshes
ERROR_HOLD = 5  # Seconds an error stays on the dashboard after it last happened

# Messages the receiver prints that are worth showing (it also prints boot logs when reset)
RECEIVER_ERROR_WORDS = ("error", "fail", "wrong")

# Serial read errors in a row before reconnecting (e.g. the receiver was unplugged)
MAX_SERIAL_ERRORS = 5

# Seconds between attempts to open the database after it failed
# (shorter than ERROR_HOLD, so the warning stays up until it opens)
DB_RETRY_INTERVAL = 3

redis_client = redis.Redis.from_url(REDIS_URL)

# Latest receiver (or database) error and when it happened
receiver_error = None
receiver_error_at = 0.0
status_published_at = 0.0

# Database connection, None until it opens successfully
db = None
db_attempted_at = 0.0

# (table, day) pairs that already have a per day view
day_views = set()


## Database ##
def open_database():
    # Connect and create the tables. Errors are shown on the dashboard, and
    # get_database() tries again later
    global db, db_attempted_at
    db_attempted_at = time.time()
    close_database()

    con = None
    try:
        con = sqlite3.connect(DB_PATH)
        for car_id in CARS:
            setup_table(car_id, con)
    except sqlite3.Error as e:
        print("Error opening database:", e)
        set_receiver_error(f"Can't open database, packets aren't being saved: {e}")
        if con is not None:
            con.close()
        return None

    print("Opened database", DB_PATH)
    db = con
    return db


def close_database():
    global db
    if db is not None:
        try:
            db.close()
        except sqlite3.Error:
            pass
    db = None
    day_views.clear()


def get_database():
    if db is None and time.time() - db_attempted_at >= DB_RETRY_INTERVAL:
        open_database()
    return db


def database_moved(error):
    # The file was deleted or replaced while open. SQLite then refuses to write
    # ("attempt to write a readonly database"), and reopening recreates it
    return getattr(error, "sqlite_errorname", None) == "SQLITE_READONLY_DBMOVED" or not os.path.exists(DB_PATH)


def save_packet(car_id, data):
    # Returns False if the packet was already saved. Raises sqlite3.Error if it couldn't be saved
    con = get_database()
    if con is None:
        raise sqlite3.OperationalError("database isn't open")

    try:
        return insert_data(car_id, data, con)
    except sqlite3.Error as e:
        if not database_moved(e):
            raise
        print("Database file was deleted or moved, reopening it")
        con = open_database()
        if con is None:
            raise
        return insert_data(car_id, data, con)


def setup_table(table, con):
    con.execute(f"""
        CREATE TABLE IF NOT EXISTS {table} (
            timestamp REAL PRIMARY KEY,
            ampHrs REAL,
            voltage REAL,
            current REAL,
            speed REAL,
            distance REAL,
            wattHrs REAL,
            restVoltage REAL,
            resistance REAL,
            fix INTEGER,
            gpsX REAL,
            gpsY REAL,
            throttle REAL,
            brake REAL,
            motorTemp REAL,
            batt1 REAL,
            batt2 REAL,
            batt3 REAL,
            batt4 REAL,
            ambientTemp REAL,
            roll REAL,
            pitch REAL,
            heading REAL,
            altitude REAL,
            accelX REAL,
            accelY REAL,
            accelZ REAL,
            laps NUMERIC,
            late INTEGER
        )
    """)

    days = con.execute(f"SELECT DISTINCT DATE(timestamp, 'unixepoch') FROM {table}").fetchall()
    for (day,) in days:
        create_day_view(table, day, con)
    con.commit()
    day_views.update((table, day) for (day,) in days)


def create_day_view(table, day, con):
    # A view named like "blue_445-2026-11-08" with that day's data (days are UTC, like the timestamps)
    con.execute(f"""
        CREATE VIEW IF NOT EXISTS "{table}-{day}"
        AS SELECT * FROM {table}
        WHERE DATE(timestamp, 'unixepoch') = '{day}'
    """)


def insert_data(table, data, con):
    # Returns False if the packet was already saved. The car resends a packet when its
    # delivery report is lost, even though the receiver may have gotten it
    columns = ["timestamp"] + DATA_FIELDS
    values = [data.get(column) for column in columns]

    # Before the insert, since it raises an error if the timestamp isn't a real date
    day = datetime.fromtimestamp(data["timestamp"], timezone.utc).date().isoformat()

    with con:  # Commits at the end, or rolls back on an error so the database isn't left locked
        # laps is left null here; the webserver (database.py) fills it in from the lap timing
        cursor = con.execute(
            f"INSERT OR IGNORE INTO {table} ({', '.join(columns)}) VALUES ({', '.join('?' * len(columns))})",
            values,
        )
        if (table, day) not in day_views:
            create_day_view(table, day, con)

    day_views.add((table, day))
    return cursor.rowcount > 0


## Dashboard ##
def publish_telemetry(data):
    # flask-sse is listening on the channel "sse", "type" is the SSE event name
    redis_client.publish("sse", json.dumps({
        "type": "telemetry",
        "data": data
    }))


def publish_receiver_status():
    global status_published_at
    error = receiver_error
    if time.time() - receiver_error_at >= ERROR_HOLD:
        error = None

    try:
        redis_client.set(RECEIVER_STATUS_KEY, json.dumps({"error": error}), ex=STATUS_TTL)
    except redis.RedisError as e:
        print("Error publishing receiver status:", e)
    status_published_at = time.time()


def refresh_receiver_status():
    # Called often from the read loop, so only publish every STATUS_INTERVAL
    if time.time() - status_published_at >= STATUS_INTERVAL:
        publish_receiver_status()


def set_receiver_error(message):
    # Show an error on the dashboard right away, it clears ERROR_HOLD seconds after it stops happening
    global receiver_error, receiver_error_at
    receiver_error = message
    receiver_error_at = time.time()
    publish_receiver_status()


def clear_receiver_error():
    global receiver_error
    receiver_error = None
    publish_receiver_status()


## Serial ##
def connect_serial():
    # Keep trying until we find the receiver
    while True:
        error = "Receiver not connected"
        try:
            for port in serial.tools.list_ports.comports():
                if any(chip in port.description for chip in RECEIVER_USB_CHIPS):
                    print("Connecting to", port.device)
                    ser = serial.Serial(port.device, 115200, timeout=1)
                    clear_receiver_error()
                    return ser
        except Exception as e:
            print("Error establishing serial connection:", e)
            error = f"Can't open receiver: {e}"

        set_receiver_error(error)
        time.sleep(1)


def reconnect_serial(ser):
    print("Restarting Serial Connection!")
    try:
        ser.close()
    except Exception:
        pass
    return connect_serial()


def handle_receiver_message(line):
    # Non JSON lines are messages from the receiver. Errors are shown on the dashboard
    if any(word in line.lower() for word in RECEIVER_ERROR_WORDS):
        set_receiver_error(f"Receiver: {line}")


def handle_packet(line):
    data = json.loads(line)
    if not isinstance(data, dict):
        raise ValueError("not a JSON object")

    car_id = data.get("id")
    if car_id not in CARS:
        raise ValueError(f"Unknown car id: {car_id}")

    # The receiver sends the timestamp in milliseconds, convert it back to seconds
    if data["timestamp"] is not None:
        data["timestamp"] /= 1000

    # Save before publishing, so a resent packet isn't shown on the dashboard twice.
    # A database error still lets the packet through to the dashboard
    if data["timestamp"] is None:
        print("No timestamp for packet! Skipping database insertion!")
        set_receiver_error(f"Packet from {CARS[car_id]['name']} has no timestamp, not saved")
    else:
        try:
            if not save_packet(car_id, data):
                print("Duplicate packet, skipping")
                return
        except sqlite3.Error as e:
            print("Data store error:", e)
            set_receiver_error(f"Data store error, packets aren't being saved: {e}")

    try:
        publish_telemetry(data)
    except redis.RedisError as e:
        print("Error publishing to Redis:", e)


def main():
    open_database()
    ser = connect_serial()

    serial_errors = 0
    while True:
        refresh_receiver_status()
        get_database()  # Retries opening it if it failed

        try:
            line = ser.readline().decode(errors="ignore").strip()
            serial_errors = 0
        except Exception as e:
            print("Serial read error:", e)
            set_receiver_error(f"Receiver serial error: {e}")

            serial_errors += 1
            if serial_errors >= MAX_SERIAL_ERRORS:
                ser = reconnect_serial(ser)
                serial_errors = 0

            time.sleep(0.1)
            continue

        # Empty if the read timed out
        if not line:
            continue

        print(line)

        if not line.startswith("{"):
            handle_receiver_message(line)
            continue

        try:
            handle_packet(line)
        except (ValueError, KeyError, TypeError) as e:
            print("Bad packet:", e)
            set_receiver_error(f"Bad packet from receiver: {e}")
        except Exception as e:
            # Keep running so one odd packet doesn't stop the telemetry
            print("Error handling packet:", repr(e))
            set_receiver_error(f"Error handling packet: {e!r}")


if __name__ == "__main__":
    main()
