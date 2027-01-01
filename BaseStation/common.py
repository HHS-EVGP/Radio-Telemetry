import os

# Settings shared by station.py, dummydata.py, and the webserver (frontend/*.py)
# (webserver.py also passes CARS and PAGE_SETTINGS to the pages)

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DB_PATH = os.path.join(BASE_DIR, "EVGPTelemetry.sqlite")

# Car ids are also the database table names. They must match CAR_ID in Car/packet.h
# accent is the CSS class (in frontend/input.css) that sets the car's color on the dashboard
CARS = {
    "blue_445": {"name": "Blue Car", "accent": "car-blue"},
    "red_111": {"name": "Red Car", "accent": "car-red"},
}

# Redis config
REDIS_URL = "redis://localhost:6379/0"
SSE_CHANNEL = "sse"
RECEIVER_STATUS_KEY = "receiver_status"

# Expected pakets from the car per seconds
PACKET_RATE = 5

## Race strategy settings based on historical data ##
RACE_SECONDS = 3600
# Both 2026 races had the battery voltage collapse at about 590 Wh / 13 Ah
BUDGET_WH = 590
BUDGET_AH = 13

# Ratio of Wh per miles used to estimate optimal speed and score lap efficiency
# Wh per mile = 1.87 * mph - 1.6
WH_PER_MILE_SLOPE = 1.87
WH_PER_MILE_INTERCEPT = -1.6

# At what voltage and resistance to give the battery colapse warning
VOC_WARNING = 47.5
R_WARNING = 0.14

## Display settings ###
MAP_POINTS = 3000  # GPS points kept per car, for auto lapping and the maps
ACCEL_SECONDS = 120  # Car seconds of acceleration kept per car, for the graphs

# Seconds counted as recent on the diagnostics page
RECENT_SECONDS = 60

# Bundled settings to send through jninja
PAGE_SETTINGS = {
    "PACKET_RATE": PACKET_RATE,
    "RACE_SECONDS": RACE_SECONDS,
    "BUDGET_WH": BUDGET_WH,
    "BUDGET_AH": BUDGET_AH,
    "VOC_WARNING": VOC_WARNING,
    "R_WARNING": R_WARNING,
    "MAP_POINTS": MAP_POINTS,
    "ACCEL_SECONDS": ACCEL_SECONDS,
    "RECENT_SECONDS": RECENT_SECONDS,
}
