import os
import sqlite3
import time
import json

import redis
import serial
import serial.tools.list_ports

DB_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "EVGPTelemetry.sqlite")

# Car ids, these are also the database table names (keep in sync with webserver.py)
CARS = ["blue_445", "red_111"]

# Telemetry fields stored in the database, in column order (after timestamp)
# The names match the packet fields in the car firmware and the JSON from the receiver
DATA_FIELDS = [
    "ampHrs", "voltage", "current", "speed", "distance",
    "wattHrs", "restVoltage", "resistance",
    "fix", "gpsX", "gpsY",
    "throttle", "brake", "motorTemp", "batt1", "batt2", "batt3", "batt4",
    "ambientTemp", "roll", "pitch", "heading", "altitude",
]

# Receiver status for the dashboard, read by webserver.py and sent with the timing events
# The key expires if station.py stops refreshing it, so the dashboard can tell it isn't running
RECEIVER_STATUS_KEY = "receiver_status"
STATUS_TTL = 5  # Seconds the status lasts without a refresh
STATUS_INTERVAL = 1  # Seconds between refreshes
ERROR_HOLD = 5  # Seconds an error stays on the dashboard after it last happened

# Messages the receiver prints that are worth showing (it also prints boot logs when reset)
RECEIVER_ERROR_WORDS = ("error", "fail", "wrong")

# Connect to Redis
redis_client = redis.Redis(host='localhost', port=6379, db=0)

# Latest receiver error and when it happened
receiver_error = None
receiver_error_at = 0.0
status_published_at = 0.0


def setup_table(table, con):
    # Create the table if needed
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
            laps NUMERIC
        )
    """)

    # Create a view (named like "blue_445-2026-11-08") for each day that has data
    # Days are only checked at startup, so today's view appears after a restart
    days = con.execute(f"""
        SELECT DISTINCT DATE(timestamp, 'unixepoch') AS day
        FROM {table}
        ORDER BY day
    """).fetchall()

    for (day,) in days:
        con.execute(f"""
            CREATE VIEW IF NOT EXISTS "{table}-{day}"
            AS SELECT * FROM {table}
            WHERE DATE(timestamp, 'unixepoch') = '{day}'
        """)
    con.commit()


def publish_telemetry(data):
    # flask-sse is listening on the channel "sse", "type" is the SSE event name
    redis_client.publish('sse', json.dumps({
        "type": "telemetry",
        "data": data
    }))


def publish_receiver_status():
    global status_published_at
    error = receiver_error if time.time() - receiver_error_at < ERROR_HOLD else None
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


def insert_data(table, data, con):
    columns = ["timestamp"] + DATA_FIELDS
    values = [data.get(column) for column in columns]

    # laps is left null here; webserver.py fills it in from the lap timing
    con.execute(
        f"INSERT INTO {table} ({', '.join(columns)}) VALUES ({', '.join('?' * len(columns))})",
        values,
    )
    con.commit()


def connect_serial():
    # Keep trying until we find the receiver esp32 (by its USB to UART bridge chip)
    while True:
        error = "Receiver not connected"
        try:
            for port in serial.tools.list_ports.comports():
                if "CP210" in port.description or "CH340" in port.description:
                    print("Connecting to", port.device)
                    ser = serial.Serial(port.device, 115200, timeout=1)
                    clear_receiver_error()
                    return ser
        except Exception as e:
            print("Error establishing serial connection:", e)
            error = f"Can't open receiver: {e}"

        set_receiver_error(error)
        time.sleep(1)


def handle_line(line, con):
    data = json.loads(line)

    car_id = data.get("id")
    if car_id not in CARS:
        raise ValueError(f"Unknown car id: {car_id}")

    # The receiver sends the timestamp in milliseconds, convert it back to seconds
    if data["timestamp"] is not None:
        data["timestamp"] /= 1000

    # Send the data to the dashboard. If Redis is down, still save the data
    try:
        publish_telemetry(data)
    except redis.RedisError as e:
        print("Error publishing to Redis:", e)

    if data["timestamp"] is None:
        print("No timestamp for packet! Skipping database insertion!")
        return

    insert_data(car_id, data, con)


def main():
    con = sqlite3.connect(DB_PATH)
    for car_id in CARS:
        setup_table(car_id, con)

    ser = connect_serial()

    # Constantly read and process the serial connection
    serial_errors = 0
    while True:
        refresh_receiver_status()
        try:
            line = ser.readline().decode(errors='ignore').strip()
            serial_errors = 0
        except Exception as e:
            print("Serial read error:", e)
            set_receiver_error(f"Receiver serial error: {e}")

            # Reconnect after several errors in a row (e.g. the receiver was unplugged)
            serial_errors += 1
            if serial_errors >= 5:
                print("Restarting Serial Connection!")
                try:
                    ser.close()
                except Exception:
                    pass
                ser = connect_serial()
                serial_errors = 0

            time.sleep(0.1)
            continue

        # Empty if the read timed out
        if not line:
            continue

        print(line)

        # Non JSON lines are messages from the receiver. Errors are shown on the dashboard
        if not line.startswith("{"):
            if any(word in line.lower() for word in RECEIVER_ERROR_WORDS):
                set_receiver_error(f"Receiver: {line}")
            continue

        try:
            handle_line(line, con)
        except (ValueError, KeyError, TypeError) as e:
            print("Bad packet:", e)
            set_receiver_error(f"Bad packet from receiver: {e}")
        except sqlite3.Error as e:
            print("Data store error:", e)


if __name__ == "__main__":
    main()
