import sqlite3
import time
import math
import random

from common import CARS, PACKET_RATE, WH_PER_MILE_INTERCEPT, WH_PER_MILE_SLOPE
from station import open_database, publish_telemetry, refresh_receiver_status, save_packet

# This file Sends fake but plausible telemetry for each car driving laps of an oval track

SAVE = False # Whether or not to save data to a database to test database functions
LAP_LENGTH = 900  # Meters
TRACK_WIDTH = 50  # Half the size of the oval, in meters
TRACK_HEIGHT = 20
GPS_ORIGIN_X = -8574000  # Where the track is on the map, in meters
GPS_ORIGIN_Y = 4705000
METERS_PER_MILE = 1609.34
CORNER_RADIUS = 38  # Meters, for the sideways acceleration
GRAVITY = 9.81  # m/s^2


def new_car():
    return {
        "lap": random.random(),  # Fraction of the way around the track, so the cars start apart
        "distance": 0.0,
        "ampHrs": 0.0,
        "wattHrs": 0.0,
        "motorTemp": 25.0,
    }


def step(car_id, car, dt):
    # Angle around the oval, the corners are at the ends (0 and pi)
    angle = 2 * math.pi * car["lap"]
    corner = math.cos(angle) ** 2  # 1 in the middle of a corner, 0 on the straights

    # Slower in the corners, faster on the straights. This averages about 18 mph,
    # which uses about the 590 Wh budget in the hour long race
    speed = 22 - 8 * corner + random.uniform(-1, 1)  # mph
    meters = speed * METERS_PER_MILE / 3600 * dt
    car["lap"] = (car["lap"] + meters / LAP_LENGTH) % 1
    car["distance"] += meters / METERS_PER_MILE

    # The battery sags as it is used and collapses after about 12.5 Ah
    used = car["ampHrs"]
    resistance = 0.1 + max(0.0, used - 11) * 0.03
    rest_voltage = 51 - 0.25 * used - max(0.0, used - 12.5) * 4
    # Power from the historical data fit used for the strategy (common.py)
    power = (WH_PER_MILE_SLOPE * speed + WH_PER_MILE_INTERCEPT) * speed
    current = power / rest_voltage
    voltage = rest_voltage - resistance * current
    car["ampHrs"] += current * dt / 3600
    car["wattHrs"] += voltage * current * dt / 3600
    car["motorTemp"] += (current * 0.02 - (car["motorTemp"] - 25) * 0.002) * dt

    # Forward acceleration is the rate of change of the speed above (without the random part),
    # and sideways is toward the inside of the corner, which is always to the left
    speed_ms = speed * METERS_PER_MILE / 3600
    accel_x = 8 * METERS_PER_MILE / 3600 * math.sin(2 * angle) * 2 * math.pi * speed_ms / LAP_LENGTH
    accel_y = speed_ms ** 2 / CORNER_RADIUS * corner

    # Compass heading of the direction the car is moving (counterclockwise around the oval)
    heading = math.degrees(math.atan2(-TRACK_WIDTH * math.sin(angle), TRACK_HEIGHT * math.cos(angle))) % 360

    return {
        "id": car_id,
        "timestamp": time.time(),
        "ampHrs": car["ampHrs"],
        "voltage": voltage,
        "current": current,
        "speed": speed,
        "distance": car["distance"],
        "wattHrs": car["wattHrs"],
        "restVoltage": rest_voltage,
        "resistance": resistance,
        "fix": True,
        "gpsX": GPS_ORIGIN_X + TRACK_WIDTH * math.cos(angle),
        "gpsY": GPS_ORIGIN_Y + TRACK_HEIGHT * math.sin(angle),
        "throttle": min(1000.0, current * 25),
        "brake": 0.0,
        "motorTemp": car["motorTemp"],
        "batt1": 28 + used * 0.8,
        "batt2": 27 + used * 0.9,
        "batt3": 29 + used * 0.7,
        "batt4": 28 + used * 1.0,
        "ambientTemp": 22.0,
        "roll": 6 * corner,
        "pitch": 0.0,
        "heading": heading,
        "altitude": 50.0,
        "accelX": accel_x + random.uniform(-0.2, 0.2),
        "accelY": accel_y + random.uniform(-0.2, 0.2),
        "accelZ": GRAVITY + random.uniform(-0.3, 0.3),
        "late": False,
    }


def main():
    if SAVE:
        open_database()

    cars = {car_id: new_car() for car_id in CARS}
    while True:
        # Report a healthy receiver, so the dashboard doesn't warn that station.py isn't running
        refresh_receiver_status()
        for car_id, car in cars.items():
            data = step(car_id, car, 1 / PACKET_RATE)
            if SAVE:
                try:
                    save_packet(car_id, data)
                except sqlite3.Error as e:
                    print("Error saving packet:", e)
            publish_telemetry(data)
        time.sleep(1 / PACKET_RATE)


if __name__ == "__main__":
    main()
