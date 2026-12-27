//// Late packets ////
// The race clock (race, raceActive, raceSecondsNow) is in page.js
// The car sends its newest packet first and fills in the ones it couldn't deliver afterwards.
// Only the car's timestamps are compared, so the car and base station clocks don't need to agree.
// The newest packet is live, and a late packet is placed by how far it is behind the newest one
// The backlog is sent newest first, so real late packets count down in time. Late packets
// that keep counting up are live, and the packet on display had a clock that jumped ahead
// (it would otherwise freeze the readings until the car's clock caught up to it)

// True when a packet was recorded before the one on display
function isLatePacket(car, data) {
  const timestamp = toNum(data.timestamp);
  const behind = toNum(car.lastPacket?.timestamp) - timestamp;
  if (!(behind > 0 && behind < LATE_PACKET_MAX)) {
    car.lateRun = null;
    return false;
  }

  const run = car.lateRun;
  if (run && timestamp > run.last && timestamp - run.last <= LATE_PACKET_RESYNC_STEP) {
    run.last = timestamp;
  } else {
    car.lateRun = { first: timestamp, last: timestamp };
  }
  if (car.lateRun.last - car.lateRun.first < LATE_PACKET_RESYNC) return true;

  car.lateRun = null;
  return false;
}

//// Per car state for the pace and energy metrics ////
// The laps, their energy, and the battery warning are kept by the server (webserver.py) and come
// in the timing events, so every dashboard shows the same numbers
const cars = {};

function newCarState() {
  return {
    lastPacket: null, // The newest packet (by car time), the one on display
    lateRun: null, // {first, last} car times of the late packets in a row that count up, from isLatePacket
    lastReceived: null, // Last time we got a packet
    dataT: null, // Race time the newest packet arrived, the "now" for the metrics
    wh: null, // Wh used, from the car
    ampHrs: null,
    // [x, y, current, speed, timestamp] GPS points in time order: the server's recent points
    // (/api/track) and the ones this page received since
    points: [],
    // From the timing events
    lapCount: null,
    startTs: null, // Car timestamp where the race started
    lapStartTs: null, // Car timestamp where the lap in progress started
    lastLap: null, // {seconds, wh, miles} of the last complete lap, from the database
    lapMiles: null, // Typical lap length in miles, from the last few complete laps
    batt: { voc: null, r: null, lowCount: 0 }, // Latest estimate from the car, and how many in a row were low (at most one per 25 s)
    mapHover: null, // The map point under the pointer, shown in the map tooltip
    mapView: null, // How the map fits GPS meters to canvas pixels, from drawMap
    mapDrag: null, // The auto lap line drag in progress
    // The auto lap settings from the server (which marks the laps). line is two [x, y] GPS points
    autoLap: { enabled: false, line: null },
  };
}

function carState(carId) {
  cars[carId] ??= newCarState(); // a ??= b is a shorthand for a = a ?? b
  return cars[carId];
}

// Take a car's laps and battery estimate from a timing event. Returns true if the lap
// in progress (or the race) starts somewhere else, so the map needs drawing again
function applyCarTiming(carId, timing) {
  const car = carState(carId);
  const startTs = timing.startTs ?? null;
  const lapStartTs = timing.lapStartTs ?? null;
  const lapMoved = startTs !== car.startTs || lapStartTs !== car.lapStartTs;
  car.lapCount = timing.laps ?? null;
  car.startTs = startTs;
  car.lapStartTs = lapStartTs;
  car.lastLap = timing.lastLap ?? null;
  car.lapMiles = timing.lapMiles ?? null;
  if (timing.battery) car.batt = timing.battery;
  return lapMoved;
}

function allowedPower(wh, t) {
  if (wh == null || t == null) return null;
  const remaining = Math.max(30, RACE_SECONDS - t);
  return Math.max(0, BUDGET_WH - wh) / remaining * 3600; // Allowed power stops at 0 so that it does not grow after it is all used
}

// Average power the clean lap fit expects at a speed
// power = mph * Wh per mile = SLOPE * mph^2 + INTERCEPT * mph
function modelPower(mph) {
  return WH_PER_MILE_SLOPE * mph * mph + WH_PER_MILE_INTERCEPT * mph;
}

// Lap speed that would use exactly this much power on average (modelPower solved for mph).
// efficiency scales the fit to how much power the car really used (1 is the fit itself)
function targetSpeed(power, efficiency = 1) {
  if (power == null) return null;
  const a = WH_PER_MILE_SLOPE;
  const b = WH_PER_MILE_INTERCEPT;
  return (-b + Math.sqrt(b * b + 4 * a * power / efficiency)) / (2 * a);
}

// Average power and speed of the last complete lap. efficiency is the lap's power compared
// to what the clean lap fit expects at its speed (1 if its speed is unknown)
function lastLapRates(car) {
  const lap = car.lastLap;
  if (lap?.wh == null || !(lap.seconds > 0)) return { power: null, speed: null, efficiency: 1 };
  const hours = lap.seconds / 3600;
  const power = lap.wh / hours;
  const speed = lap.miles > 0 ? lap.miles / hours : null;
  const expected = speed != null ? modelPower(speed) : NaN;
  const efficiency = expected > 0 && power > 0 ? power / expected : 1;
  return { power, speed, efficiency };
}

// The server counts the battery estimates (telemetry.py). Estimates staying low for 25 s trigger the warning
function batteryStatus(batt) {
  if (batt.lowCount >= 2) return { text: "Collapse warning", short: "Battery low", tone: "red" };
  if (batt.lowCount === 1) return { text: "Watch", short: "Battery watch", tone: "amber" };
  if (batt.voc != null) return { text: "Healthy", short: "Battery OK", tone: "green" };
  return { text: "Estimating…", short: "Battery —", tone: "gray" }; // short is for the pit board
}

// When true, every car's auto lap line is kept at the same spot on the track
let autoLapSync = false;
// The auto lap controls and lines only show on a page with the race controls unlocked
let autoLapAuthed = false;
// The last settings from the server, to go back to when a change can't be saved
let autoLapSaved = null;
// Stops drawMap from placing (and saving) a new line again right after a save failed
let autoLapSaveFailed = false;

// Copy one car's auto lap line to every other car. If it doesn't have a line yet, it takes another car's
function syncAutoLapLines(carId) {
  const carWithLine = Object.values(cars).find((car) => car.autoLap.line);
  const source = carState(carId).autoLap.line ? carState(carId) : carWithLine;
  if (!source) return;
  for (const car of Object.values(cars)) {
    car.autoLap.line = source.autoLap.line.map((end) => [...end]);
  }
}

// The server marks the auto laps (so they're counted even with no dashboard open), and keeps the
// settings for every dashboard. It also clears a line from an earlier race when a new race starts
function applyAutoLap(settings) {
  autoLapSaved = settings;
  autoLapSaveFailed = false;
  showAutoLap(settings);
}

function showAutoLap(settings) {
  autoLapSync = settings?.sync === true;
  for (const [carId, car] of Object.entries(cars)) {
    if (car.mapDrag) continue; // Don't move the line out from under a drag, the drag sends its own
    const saved = settings?.cars?.[carId];
    car.autoLap.line = saved?.line?.map((end) => [...end]) ?? null; // Copied, since a drag changes it
    car.autoLap.enabled = autoLapAuthed && saved?.enabled === true;
  }
  setAutoLapSync(autoLapSync);
  Object.entries(cars).forEach(([carId, car]) => setAutoLap(carId, car.autoLap.enabled));
}

async function loadAutoLap() {
  try {
    applyAutoLap(await fetchJson("/api/autolap"));
  } catch (err) {
    console.error("Error loading auto lap settings:", err);
  }
}

// Go back to the server's settings, so the page doesn't show a change that wasn't saved
function revertAutoLap() {
  autoLapSaveFailed = true;
  showAutoLap(autoLapSaved);
}

// Send this page's auto lap settings to the server, which sends them on to every dashboard
async function saveAutoLap() {
  if (!autoLapAuthed) return;
  const body = { sync: autoLapSync, cars: {} };
  for (const [carId, car] of Object.entries(cars)) {
    body.cars[carId] = { enabled: car.autoLap.enabled, line: car.autoLap.line };
  }
  try {
    const response = await fetch("/autolap", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (response.status === 401) {
      showControls(false);
      return;
    }
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      revertAutoLap();
      alert(data.error ?? "Couldn't save the auto lap settings");
    }
  } catch (err) {
    console.error("Error saving auto lap settings:", err);
    revertAutoLap();
    alert("Unable to reach the server");
  }
}

//// Map points ////
// Add GPS points the page missed (from the server's /api/track). Points already on the page
// are kept, so the map tooltip can keep its point. Points are [x, y, current, speed, timestamp]
function mergeMapPoints(carId, points) {
  const car = carState(carId);
  const byTime = new Map(car.points.map((point) => [point[4], point]));
  for (const point of points) {
    if (!byTime.has(point[4])) byTime.set(point[4], point);
  }
  car.points = [...byTime.values()].sort((a, b) => a[4] - b[4]).slice(-TRACK_POINTS);
}

// Add one point where it belongs in time (late packets fill in earlier times), unless it's already there
function addMapPoint(car, point) {
  const points = car.points;
  let index = points.length;
  while (index > 0 && points[index - 1][4] > point[4]) index--;
  if (index > 0 && points[index - 1][4] === point[4]) return;
  points.splice(index, 0, point);
  if (points.length > TRACK_POINTS) points.shift();
}

// The points from a car timestamp on (points are in time order)
function pointsSince(points, timestamp) {
  let low = 0;
  let high = points.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (points[mid][4] < timestamp) low = mid + 1;
    else high = mid;
  }
  return points.slice(low);
}

// Take in a packet. late is true for a packet older than the one on display, which only fills in the map
function updateMetrics(carId, data, late = false) {
  const car = carState(carId);

  if (!late) {
    car.dataT = raceSecondsNow();
    // Energy totals come from the car (watt hours are integrated on the car)
    const ah = toNum(data.ampHrs);
    const wh = toNum(data.wattHrs);
    car.ampHrs = Number.isFinite(ah) ? ah : null;
    if (Number.isFinite(wh)) car.wh = wh;
  }

  // Map points match the server's (add_map_point in telemetry.py): missing current is 0 A,
  // and a point needs a GPS fix and a timestamp
  const x = toNum(data.gpsX);
  const y = toNum(data.gpsY);
  const timestamp = toNum(data.timestamp);
  if (data.fix !== true || !Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(timestamp)) return;
  const current = toNum(data.current);
  const speed = toNum(data.speed);
  addMapPoint(car, [x, y, Number.isFinite(current) ? current : 0, Number.isFinite(speed) ? speed : null, timestamp]);
}

function budgetTone(percent) {
  return levelTone(percent, 100, OVER_BUDGET_PERCENT);
}

// Pace advice pill text and tone, from the last lap's speed vs. the target speed
function paceAdvice(active, lapCount, target, speed) {
  if (!active) return ["Waiting for race", "gray"];
  if (!lapCount) return ["Waiting for first lap", "gray"];
  if (!Number.isFinite(target) || !Number.isFinite(speed)) return ["Measuring pace…", "gray"];

  const diff = speed - target;
  if (Math.abs(diff) < ON_PACE_MPH) return ["On pace", "green"];
  if (diff > 0) return [`Ease off ${diff.toFixed(1)} mph`, diff > FAR_OVER_PACE_MPH ? "red" : "amber"];
  return [`Room to push ${(-diff).toFixed(1)} mph`, "green"];
}

function renderMetrics(carId) {
  const car = carState(carId);
  // Metrics use the time of the newest data, so the totals and the time always match
  // (they don't drift while the car is out of range or catching up on a backlog)
  const t = car.dataT;
  const active = raceActive() && t != null;
  const ready = active && t >= MIN_PROJECTION_SECONDS;

  // Linear projections of energy and amp hours to the end of the race
  const projWh = ready && car.wh != null ? car.wh / t * RACE_SECONDS : null;
  const projWhPct = projWh != null ? projWh / BUDGET_WH * 100 : null;
  const projWhTone = projWhPct != null ? budgetTone(projWhPct) : null;
  setNum(carId + "projWh", projWh, 0);
  setNum(carId + "projWhPct", projWhPct, 0);
  setNum(carId + "pitEnergy", projWhPct, 0);
  setWidth(carId + "projWhBar", projWhPct / PROJECTION_MAX * 100);
  setTone(document.getElementById(carId + "projWhBar"), BG_TONES, projWhTone ?? "green");
  setTone(document.getElementById(carId + "pitEnergy"), TEXT_TONES, projWhTone);
  setTone(document.getElementById(carId + "projWhPct"), TEXT_TONES, projWhTone);

  const projAh = ready && car.ampHrs != null ? car.ampHrs / t * RACE_SECONDS : null;
  const projAhPct = projAh != null ? projAh / BUDGET_AH * 100 : null;
  setNum(carId + "estEndAmpHrs", projAh, 2);
  setWidth(carId + "projAhBar", projAhPct / PROJECTION_MAX * 100);
  setTone(document.getElementById(carId + "projAhBar"), BG_TONES, budgetTone(projAhPct));

  // Last lap's power and speed vs. what the budget allows. The target speed uses the last
  // lap's efficiency, so it's the speed that would have made that lap use the allowed power
  const rates = active ? lastLapRates(car) : { power: null, speed: null, efficiency: 1 };
  const allowed = active ? allowedPower(car.wh, t) : null;
  const target = targetSpeed(allowed, rates.efficiency);
  setNum(carId + "powerLastLap", rates.power, 0);
  setNum(carId + "powerAllowed", allowed, 0);
  setWidth(carId + "powerBar", rates.power / POWER_MAX * 100);
  const powerMark = document.getElementById(carId + "powerMark");
  if (powerMark) {
    powerMark.style.left = toPercent(allowed / POWER_MAX * 100) + "%";
    powerMark.hidden = allowed == null;
  }
  const overPower = rates.power != null && allowed != null && rates.power / allowed * 100 > OVER_BUDGET_PERCENT;
  setTone(document.getElementById(carId + "powerBar"), BG_TONES, overPower ? "red" : "green");

  // Update the speed target
  const miles = car.lapMiles;
  const targetLapTime = target > 0 && miles != null ? formatLapTime(miles / target * 3600) : null;
  setNum(carId + "targetSpeed", target, 1);
  setText(carId + "targetLapTime", targetLapTime);
  setNum(carId + "targetSpeedGauge", target, 1);
  setNum(carId + "lastLapSpeed", rates.speed, 1);
  updateSpeedTarget(carId, target); // Update the visual

  // Without the lap's distance, the fit gives the speed that goes with the lap's power
  const lapSpeed = rates.speed ?? targetSpeed(rates.power);
  const [adviceText, adviceTone] = paceAdvice(active, car.lapCount, target, lapSpeed);
  setPill(carId + "paceAdvice", adviceText, adviceTone);

  // Update the battery warning on the page
  const status = batteryStatus(car.batt);
  setText(carId + "battStatus", status.text);
  setTone(document.getElementById(carId + "battStatus"), TEXT_TONES, status.tone);
  setPill(carId + "pitBattery", status.short, status.tone);
}
