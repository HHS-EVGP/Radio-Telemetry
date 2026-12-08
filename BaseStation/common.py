import os

# Settings shared by station.py, dummydata.py, and webserver.py
# (webserver.py also passes CARS and LATE_PACKET_MAX to the dashboard)

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DB_PATH = os.path.join(BASE_DIR, "EVGPTelemetry.sqlite")

REDIS_URL = "redis://localhost:6379/0"

# Car ids are also the database table names. They must match CAR_ID in Car/packet.h
# accent is the CSS class (in frontend/input.css) that sets the car's color on the dashboard
CARS = {
    "blue_445": {"name": "Blue Car", "accent": "car-blue"},
    "red_111": {"name": "Red Car", "accent": "car-red"},
}

# Redis key where station.py reports the receiver's status for the dashboard
RECEIVER_STATUS_KEY = "receiver_status"

# Seconds a packet can be behind the newest one and still count as a late (backlog) packet.
# Further back means the car's clock jumped, so it's treated as the newest packet instead
LATE_PACKET_MAX = 600
