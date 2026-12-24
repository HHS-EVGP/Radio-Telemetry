// Race strategy settings, from the 2025-26 race data analysis
const RACE_SECONDS = 3600;
const BUDGET_WH = 590; // Both 2026 races had the battery voltage collapse at about 590 Wh / 13 Ah
const BUDGET_AH = 13;
const WH_PER_MILE_SLOPE = 1.87; // Clean laps: Wh per mile = 1.87 * mph - 1.6
const WH_PER_MILE_INTERCEPT = -1.6;
const RECENT_SECONDS = 180; // Energy and distance history kept for finding the totals at a lap mark
const MIN_PROJECTION_SECONDS = 30; // Period to not give projections because they are too noisy
const ON_PACE_MPH = 0.5; // Speed difference from the target that still counts as on pace
const FAR_OVER_PACE_MPH = 2; // Going this much faster than the target turns the pace advice red
const OVER_BUDGET_PERCENT = 105; // Percent of the energy budget or allowed power that shows red (over 100 is amber)

// Battery collapse warning (gave 7-10 minutes warning in both 2026 races)
// The car estimates restVoltage and resistance from the voltage sag under load every 30 seconds
const VOC_WARNING = 47.5; // Volts, estimated open circuit voltage
const R_WARNING = 0.14; // Ohms, estimated pack + wiring resistance

// Display ranges
const SPEED_MAX = 35; // mph, end of the speedometer
const POWER_MAX = 1500; // W, end of the power meter
const PROJECTION_MAX = 150; // Percent of budget at the end of the projection meters
const PEDAL_SCALE = 10; // The car sends pedals as 0 to 1000, this makes them a percent
const TEMP_MAX = 80; // °C, end of the temperature bars
const HOT_TEMP = 50; // °C, temperatures above this turn red
const WARM_TEMP = 40;
// Unplugged thermistors may float, which the car catches, but it is good to be safe on this side too
const DISCONNECTED_TEMP = -10;
const PEAK_CURRENT_OK = 30; // A, lap peak currents (98th percentile) above these are harsh on the battery
const PEAK_CURRENT_HIGH = 40;
const MAP_CURRENT_MAX = 40; // A, red end of the map colors
const MAP_CURRENT_MIN = -25; // A, blue end of the map colors (regen, the most regen historically has been -18 A)
const BRAKE_ON = 5; // Percent of brake that counts as braking
const CURRENT_ON = 5; // A drawn while braking that counts as "braking under power"
const STALE_SECONDS = 3; // Seconds without a packet before a car shows as stale
const OFFLINE_SECONDS = 30;
const STREAM_TIMEOUT_SECONDS = 5; // Seconds without any event from the server before reconnecting
const TRACK_POINTS = 3000; // GPS points kept for the map outline
const TRAIL_POINTS = 150; // GPS points shown on the live map when no race is running
const CHART_LAPS = 15; // Laps shown in the lap energy chart
const LAP_LENGTH_LAPS = 5; // Recent complete laps used to measure the lap length for the target lap time

// localStorage keys. They're two separate keys because the race metrics only last one race, and the auto lap settings carry over
const STORAGE_KEY = "evgpRaceMetrics";
const AUTO_LAP_KEY = "evgpAutoLap";
const AUTO_LAP_MIN_SECONDS = 5; // Race seconds after a lap mark before the auto lap line can mark another (stops GPS jitter on the line from double counting)
const AUTO_LAP_MAX_GAP = 3; // Seconds between two GPS points before the step between them is too long to trust for a line crossing

// Lap analysis page (/laps)
const PACKET_RATE = 5; // Packets per second the car sends (one per GPS update), for the data received percents
const LAPS_REFRESH_SECONDS = 10; // How often the laps are reloaded while the race is running
const FULL_THROTTLE = 95; // Percent of throttle that counts as full throttle
const COAST_PEDAL = 5; // Throttle percent below which the car is coasting (when the brake isn't on, see BRAKE_ON)
const LAP_CHART_GAP = 2; // Seconds between points that breaks the lines in the lap charts (missing data)
const DATA_LOW_PERCENT = 90; // Percent of a lap's packets in the database below which the lap's numbers are marked as uncertain

// Diagnostics page (/diagnostic)
const RATE_HISTORY_SECONDS = 120; // Seconds shown in the packets per second chart
const FIELD_HISTORY_SECONDS = 60; // Seconds of each field's values kept for its valid percent and sparkline
const GAP_SECONDS = 1; // Car seconds between live packets that count as a gap in the link
const GAP_LIST_LENGTH = 8; // Recent gaps listed for each car
const DIAGNOSTIC_POLL_SECONDS = 3; // How often the database and receiver health is checked

// Numeric telemetry fields and their decimal places. Each one is shown in the element with id <carId><field>
const NUMERIC_FIELDS = {
  throttle: 0, brake: 0,
  ambientTemp: 1, motorTemp: 1, batt1: 1, batt2: 1, batt3: 1, batt4: 1,
  ampHrs: 2, voltage: 1, current: 1, speed: 1, distance: 2,
  wattHrs: 0, restVoltage: 2, resistance: 3,
  roll: 1, pitch: 1, heading: 0, altitude: 1,
  gpsX: 1, gpsY: 1,
};

const TEMP_FIELDS = ["motorTemp", "batt1", "batt2", "batt3", "batt4", "ambientTemp"];

// Helper to set text content if element exists
function setText(id, text) {
  const elem = document.getElementById(id);
  if (elem) {
    elem.textContent = text ?? "—";
  }
}

// A number from the telemetry, or NaN if it's missing (null/undefined, or NAN on the car)
function toNum(value) {
  const parsed = parseFloat(value);
  return Number.isFinite(parsed) ? parsed : NaN;
}

// Helper to show a number with a fixed number of decimals, or a dash if it's missing
function setNum(id, num, decimals = 1) {
  const elem = document.getElementById(id);
  if (!elem) return;
  const value = toNum(num);
  elem.textContent = Number.isFinite(value) ? value.toFixed(decimals) : "—";
}

// Clamp returns the value to the range (min, max)
function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

// A percent kept between 0 and 100, or 0 if it's missing
function toPercent(value) {
  return Number.isFinite(value) ? clamp(value, 0, 100) : 0;
}

function setWidth(id, percent) {
  const elem = document.getElementById(id);
  if (elem) elem.style.width = toPercent(percent) + "%";
}

function setHeight(id, percent) {
  const elem = document.getElementById(id);
  if (elem) elem.style.height = toPercent(percent) + "%";
}

// "red" above redAbove, "amber" above amberAbove, otherwise "green" (also when the value is missing)
function levelTone(value, amberAbove, redAbove) {
  if (value > redAbove) return "red";
  if (value > amberAbove) return "amber";
  return "green";
}

// Swap one of a set of classes on an element, like the pill colors
function setTone(elem, tones, tone) {
  if (!elem) return;
  elem.classList.remove(...Object.values(tones));
  if (tones[tone]) elem.classList.add(tones[tone]);
}

const PILL_TONES = { gray: "pill-gray", green: "pill-green", amber: "pill-amber", red: "pill-red" };
const TEXT_TONES = { green: "text-good", amber: "text-warn", red: "text-bad" };
const BG_TONES = { green: "bg-good", amber: "bg-warn", red: "bg-bad" };

function setPill(id, text, tone) {
  const elem = document.getElementById(id);
  if (!elem) return;
  elem.textContent = text;
  setTone(elem, PILL_TONES, tone);
}

function formatClock(seconds) {
  if (!Number.isFinite(seconds)) return "—";
  const whole = Math.max(0, Math.floor(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

// Same m:ss.t format as the server's lap times
function formatLapTime(seconds) {
  if (!Number.isFinite(seconds)) return "—";
  const tenths = Math.floor(Math.max(0, seconds) * 10);
  const minutes = Math.floor(tenths / 600);
  const rest = tenths % 600;
  return `${minutes}:${String(Math.floor(rest / 10)).padStart(2, "0")}.${rest % 10}`;
}

// Add an item to a list that is kept in time order. Late packets fill in earlier times, so
// the item may not belong at the end. Items without a time go at the end
function insertByTime(list, item, timeOf) {
  const time = timeOf(item);
  let index = list.length;
  if (time != null) {
    while (index > 0 && timeOf(list[index - 1]) > time) index--;
  }
  list.splice(index, 0, item);
}

// True if segment p1-p2 crosses segment q1-q2. Points are [x, y]
function segmentsCross(p1, p2, q1, q2) {
  // Which side of the line a-b point c is on: 1, -1, or 0 if it's on the line
  const side = (a, b, c) => Math.sign((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]));
  // They cross when each segment's ends are on opposite sides of the other segment
  const qSplitByP = side(p1, p2, q1) * side(p1, p2, q2) < 0;
  const pSplitByQ = side(q1, q2, p1) * side(q1, q2, p2) < 0;
  return qSplitByP && pSplitByQ;
}

// Function for extracting values from the stylesheet, so that canvases can match the theme
function cssVar(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}
