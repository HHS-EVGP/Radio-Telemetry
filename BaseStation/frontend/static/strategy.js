//// Race clock ////
// Race time comes from the timing server-sent events and is advanced locally between them
const race = { status: "Not Started", seconds: null, startedAt: null, receivedAt: 0 };

function raceActive() {
  return race.status === "Running" || race.status === "Paused";
}

function raceSecondsNow() {
  if (race.seconds == null) return null;
  if (race.status !== "Running") return race.seconds; // If we're paused
  return race.seconds + (performance.now() - race.receivedAt) / 1000;
}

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

// Race time at a car timestamp, measured back from the newest packet
function raceSecondsAt(car, timestamp) {
  const behind = toNum(car.lastPacket?.timestamp) - toNum(timestamp);
  if (car.dataT == null || !Number.isFinite(behind)) return car.dataT;
  return Math.max(0, car.dataT - behind);
}


//// Per car state for the pace and energy metrics ////
const cars = {};

function newCarState() {
  return {
    lastPacket: null, // The newest packet (by car time), the one on display
    lateRun: null, // {first, last} car times of the late packets in a row that count up, from isLatePacket
    lastReceived: null, // Last time we got a packet
    dataT: null, // Race time the newest packet was recorded, the "now" for the metrics
    wh: null, // Wh used, from the car
    ampHrs: null,
    distance: null, // Miles, from the car
    recent: [], // {t, wh, distance} for the last RECENT_SECONDS of race time
    batt: { voc: null, r: null, lowCount: 0 }, // Latest estimate from the car, and how many in a row were low
    laps: [], // Completed laps
    lap: null, // The lap in progress
    lapCount: null,
    track: [], // [x, y, timestamp] GPS points for the map outline, in time order
    trail: [], // [x, y, current, speed, timestamp] most recent GPS points, in time order
    mapMode: "live",
    mapHover: null, // The map point under the pointer, shown in the map tooltip
    mapView: null, // How the map fits GPS meters to canvas pixels, from drawMap
    mapDrag: null, // The auto lap line drag in progress
    // line is two [x, y] GPS points, lineRace is the race it was placed in (null if no race
    // was running), and triggeredAt is the race time of the last lap this page marked from the line
    autoLap: { enabled: false, line: null, lineRace: null, triggeredAt: null },
  };
}

function carState(carId) {
  cars[carId] ??= newCarState(); // a ??= b is a shorthand for a = a ?? b
  return cars[carId];
}

// Parts of the car state that are saved so a page reload mid race keeps its history
const SAVED_TEMPLATE = ["recent", "laps", "lap", "lapCount", "track"];

function saveMetrics() {
  if (race.startedAt == null) return;
  const saved = { startedAt: race.startedAt, cars: {} };
  for (const [carId, car] of Object.entries(cars)) {
    saved.cars[carId] = Object.fromEntries(SAVED_TEMPLATE.map((key) => [key, car[key]]));
    saved.cars[carId].batt = { voc: car.batt.voc, r: car.batt.r, lowCount: car.batt.lowCount };
  }
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(saved));
  } catch (err) {
    console.error("Error saving race metrics:", err);
  }
}

// A new race started (or the page just opened), so start the metrics and map outline over,
// or restore the saved ones if they're from this race
function resetMetrics(startedAt) {
  let saved = null;
  try {
    saved = JSON.parse(localStorage.getItem(STORAGE_KEY));
  } catch (err) {
    saved = null;
  }

  // The saved cars might not have sent any data to this page yet
  const carIds = new Set([...Object.keys(cars), ...Object.keys(saved?.cars ?? {})]); // Merge the data seen live with loaded data
  for (const carId of carIds) {
    const car = carState(carId);
    // Reset the saved parts of the car state to their starting values from newCarState.
    // The live parts (latest packet, GPS trail, map mode) are kept
    const fresh = newCarState();
    Object.assign(car, Object.fromEntries(SAVED_TEMPLATE.map((key) => [key, fresh[key]])));
    car.batt.lowCount = 0;
    car.autoLap.triggeredAt = null;
    car.dataT = null;

    const savedCar = saved?.startedAt === startedAt ? saved.cars?.[carId] : null;
    if (savedCar) {
      Object.assign(car, Object.fromEntries(SAVED_TEMPLATE.map((key) => [key, savedCar[key] ?? fresh[key]])));
      Object.assign(car.batt, savedCar.batt);
    }
    drawMap(carId);
    drawLapChart(carId);
  }

  if (claimAutoLapLines()) {
    saveAutoLap();
    Object.entries(cars).forEach(([carId, car]) => setAutoLap(carId, car.autoLap.enabled));
  }
}

function allowedPower(wh, t) {
  if (wh == null || t == null) return null;
  const remaining = Math.max(30, RACE_SECONDS - t);
  return Math.max(0, BUDGET_WH - wh) / remaining * 3600; // Allowed power stops at 0 so that it does not grow after it is all used
}

// The car's energy and distance totals at race time t, from the recent history. A lap mark
// can be for a time before the newest data (an auto lap from a backlog burst), so this finds
// the totals at the lap mark instead of using the latest ones
function totalsAt(car, t) {
  let entry = car.recent[0];
  if (!entry) return { wh: car.wh, distance: car.distance };
  for (const next of car.recent) {
    if (next.t > t) break;
    entry = next;
  }
  return { wh: entry.wh, distance: entry.distance };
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

// Average power and speed of the last lap, if it was a complete lap. efficiency is the lap's
// power compared to what the clean lap fit expects at its speed (1 if its speed is unknown)
function lastLapRates(car) {
  const lap = car.laps.at(-1);
  if (!lap?.complete || !(lap.seconds > 0)) return { power: null, speed: null, efficiency: 1 };
  const hours = lap.seconds / 3600;
  const power = lap.wh / hours;
  const speed = lap.miles > 0 ? lap.miles / hours : null;
  const expected = speed != null ? modelPower(speed) : NaN;
  const efficiency = expected > 0 && power > 0 ? power / expected : 1;
  return { power, speed, efficiency };
}

function percentile(values, fraction) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))];
}

// The car sends its latest battery estimate in every packet, and it changes when the car
// finishes a new 30 second window. Two low estimates in a row trigger the warning
function updateBattery(batt, data) {
  const voc = toNum(data.restVoltage);
  const r = toNum(data.resistance);
  if (!Number.isFinite(voc) || !Number.isFinite(r)) return;

  const isNewEstimate = voc !== batt.voc || r !== batt.r;
  if (!isNewEstimate) return;

  batt.voc = voc;
  batt.r = r;
  const low = voc < VOC_WARNING || r > R_WARNING;
  batt.lowCount = low ? batt.lowCount + 1 : 0;
}

function batteryStatus(batt) {
  if (batt.lowCount >= 2) return { text: "Collapse warning", short: "Battery low", tone: "red" };
  if (batt.lowCount === 1) return { text: "Watch", short: "Battery watch", tone: "amber" };
  if (batt.voc != null) return { text: "Healthy", short: "Battery OK", tone: "green" };
  return { text: "Estimating…", short: "Battery —", tone: "gray" }; // short is for the pit board
}

function startLap(car, t, complete) {
  const start = totalsAt(car, t);
  return {
    startT: t,
    startWh: start.wh,
    startDistance: start.distance,
    powerAllowed: allowedPower(start.wh, t),
    currents: [],
    points: [],
    complete,
  };
}

function finishLap(car, t) {
  const lap = car.lap;
  const seconds = t - lap.startT;
  const end = totalsAt(car, t);
  const wh = lap.startWh != null && end.wh != null ? end.wh - lap.startWh : null;
  const miles = lap.startDistance != null && end.distance != null ? end.distance - lap.startDistance : null;
  car.laps.push({
    number: car.lapCount + 1,
    startT: lap.startT,
    startWh: lap.startWh,
    startDistance: lap.startDistance,
    powerAllowed: lap.powerAllowed,
    seconds,
    wh,
    miles,
    whAllowed: lap.powerAllowed != null ? lap.powerAllowed * seconds / 3600 : null,
    peakCurrent: percentile(lap.currents, 0.98),
    complete: lap.complete && wh != null,
    points: lap.points,
  });

  // Only the last and most efficient laps keep their map points
  const best = bestLap(car);
  car.laps.forEach((rec, index) => {
    if (rec !== best && index !== car.laps.length - 1) rec.points = null;
  });
}

// This finds the most efficient lap from what the client can remember
function bestLap(car) {
  let best = null;
  for (const lap of car.laps) {
    if (lap.complete && (best == null || lap.wh < best.wh)) best = lap;
  }
  return best;
}

// True if race time t is during a completed lap
function isDuringLap(lap, t) {
  return t >= lap.startT && t < lap.startT + lap.seconds;
}

// Typical lap length in miles, the median of the last few complete laps
function lapMiles(car) {
  const miles = car.laps
    .filter((lap) => lap.complete && lap.miles > 0)
    .slice(-LAP_LENGTH_LAPS)
    .map((lap) => lap.miles)
    .sort((a, b) => a - b); // Numeric sort, the default sort compares as text
  return miles.length ? miles[Math.floor(miles.length / 2)] : null; // Return the middle one
}

// Follow the lap count from the timing events. lastLapAt is the race time of the latest lap
// mark, which can be earlier than now if an auto lap came from a late (backlog) packet
function updateLaps(carId, laps, lastLapAt) {
  if (laps == null) return;
  const car = carState(carId);
  const t = raceSecondsNow() ?? 0;
  const markT = lastLapAt ?? t;

  if (car.lapCount == null || car.lap == null) {
    // Only a lap watched from its start has trustworthy totals
    car.lapCount = laps;
    car.lap = startLap(car, t, laps === 0 && t < 5);
    return;
  }

  if (laps === car.lapCount) return;

  // A lap- can only be undone here if this page saw that lap finish
  const sawLastLap = car.laps.length > 0 && car.laps.at(-1).number === car.lapCount;

  if (laps === car.lapCount + 1) {
    // Lap+: the normal case
    // The mark can be earlier than the newest data, so map points after it go to the new lap
    const points = car.lap.points;
    const split = points.findIndex((point) => raceSecondsAt(car, point[4]) > markT);
    const pointsAfter = split < 0 ? [] : points.splice(split);
    finishLap(car, markT);
    car.lap = startLap(car, markT, true);
    car.lap.points = pointsAfter;
  } else if (laps === car.lapCount - 1 && sawLastLap) {
    // Lap- undoes the last lap mark, so join that lap back onto the current one
    const undone = car.laps.pop();
    car.lap = {
      startT: undone.startT,
      startWh: undone.startWh,
      startDistance: undone.startDistance,
      powerAllowed: undone.powerAllowed,
      currents: car.lap.currents,
      points: (undone.points ?? []).concat(car.lap.points),
      complete: undone.complete && car.lap.complete,
    };
  } else {
    // The count jumped (missed events or several corrections), so the lap totals can't be trusted
    car.lap = startLap(car, markT, false);
  }

  car.lapCount = laps;
  drawLapChart(carId);
  drawMap(carId);
  renderMetrics(carId);
  saveMetrics();
}

// When true, every car's auto lap line is kept at the same spot on the track
let autoLapSync = false;

// Copy one car's auto lap line to every other car. If it doesn't have a line yet, it takes another car's
function syncAutoLapLines(carId) {
  const carWithLine = Object.values(cars).find((car) => car.autoLap.line);
  const source = carState(carId).autoLap.line ? carState(carId) : carWithLine;
  if (!source) return;
  for (const car of Object.values(cars)) {
    car.autoLap.line = source.autoLap.line.map((end) => [...end]);
    car.autoLap.lineRace = source.autoLap.lineRace;
  }
}

// The race a line placed or moved now belongs to. A line placed while no race is running is for the next race
function currentLineRace() {
  return raceActive() ? race.startedAt : null;
}

// Like the map, a line from an earlier race is cleared when a new race starts, and auto lapping
// is turned off until it's placed again. A line placed while no race was running carries into
// the race. Returns true if any line changed
function claimAutoLapLines() {
  if (race.startedAt == null) return false;
  let changed = false;
  for (const car of Object.values(cars)) {
    const auto = car.autoLap;
    if (!auto.line) continue;
    if (auto.lineRace == null && raceActive()) {
      auto.lineRace = race.startedAt;
      changed = true;
    } else if (auto.lineRace != null && auto.lineRace !== race.startedAt) {
      auto.line = null;
      auto.lineRace = null;
      auto.enabled = false;
      changed = true;
    }
  }
  return changed;
}

// The auto lap toggles and lines are saved separately from the race metrics. The toggles carry
// over between races, and the lines are cleared by claimAutoLapLines when a new race starts
function saveAutoLap() {
  const saved = { sync: autoLapSync, cars: {} };
  for (const [carId, car] of Object.entries(cars)) {
    const { enabled, line, lineRace } = car.autoLap;
    saved.cars[carId] = { enabled, line, lineRace };
  }
  try {
    localStorage.setItem(AUTO_LAP_KEY, JSON.stringify(saved));
  } catch (err) {
    console.error("Error saving auto lap settings:", err);
  }
}

function loadAutoLap() {
  let saved = null;
  try {
    saved = JSON.parse(localStorage.getItem(AUTO_LAP_KEY));
  } catch (err) {
    saved = null;
  }
  autoLapSync = saved?.sync === true;
  for (const [carId, car] of Object.entries(cars)) {
    const savedCar = saved?.cars?.[carId];
    car.autoLap.enabled = savedCar?.enabled === true;
    if (savedCar?.line) {
      car.autoLap.line = savedCar.line;
      car.autoLap.lineRace = savedCar.lineRace ?? null;
    }
  }
  if (claimAutoLapLines()) saveAutoLap();
}

// Check the GPS steps into and out of a new track point (from updateMetrics) against the car's
// auto lap line. A late packet's point lands between two older ones, so either step can be new.
// Returns the car timestamp of the crossing if a lap should be marked, otherwise undefined
function autoLapCrossing(carId, trackPoint) {
  const car = carState(carId);
  const auto = car.autoLap;
  if (!trackPoint) return undefined; // No GPS fix
  if (!auto.enabled || !auto.line) return undefined;
  if (race.status !== "Running" || car.dataT == null) return undefined;

  const index = car.track.lastIndexOf(trackPoint);
  if (index < 0) return undefined;

  const stepIn = [car.track[index - 1], trackPoint];
  const stepOut = [trackPoint, car.track[index + 1]];
  for (const [from, to] of [stepIn, stepOut]) {
    if (!from || !to) continue;
    // A step across a gap in the data (a blackout that hasn't been filled in yet) cuts
    // across the track, so it can't show where the car went
    if (to[2] - from[2] > AUTO_LAP_MAX_GAP) continue;
    if (!segmentsCross(from, to, auto.line[0], auto.line[1])) continue;

    const t = raceSecondsAt(car, to[2]); // When the point after the line was recorded
    const lastMark = Math.max(car.lap?.startT ?? 0, auto.triggeredAt ?? 0);
    if (t - lastMark < AUTO_LAP_MIN_SECONDS) continue;
    auto.triggeredAt = t;
    return to[2];
  }
  return undefined;
}

// Add a packet to the car's history. late is true for a packet older than the one on display,
// which only fills in the history. Returns the packet's point in car.track, or null without a GPS fix
function updateMetrics(carId, data, late = false) {
  const car = carState(carId);
  const timestamp = toNum(data.timestamp);
  const pointTime = Number.isFinite(timestamp) ? timestamp : null;
  // Race time the packet was recorded (raceSecondsAt measures back from the newest packet)
  const t = late ? raceSecondsAt(car, timestamp) : raceSecondsNow();
  // Race time stops while paused, so only collect history while the race is running
  const running = race.status === "Running" && t != null;
  const wh = toNum(data.wattHrs);
  const ah = toNum(data.ampHrs);
  const current = toNum(data.current);
  const distance = toNum(data.distance);

  if (!late) {
    car.dataT = t;

    if (Number.isFinite(distance)) {
      car.distance = distance;
      if (car.lap && car.lap.startDistance == null) car.lap.startDistance = distance;
    }

    // Energy totals come from the car (watt hours are integrated on the car)
    car.ampHrs = Number.isFinite(ah) ? ah : null;
    if (Number.isFinite(wh)) {
      car.wh = wh;
      // The lap in progress started before we knew the energy
      if (car.lap && car.lap.startWh == null) car.lap.startWh = wh;
    }

    updateBattery(car.batt, data);
  }

  // A late packet only has its own energy total to go by. The live total is kept through
  // packets that are missing it
  let recentWh = car.wh;
  if (late) recentWh = Number.isFinite(wh) ? wh : null;

  if (running && recentWh != null) {
    const entry = { t, wh: recentWh, distance: Number.isFinite(distance) ? distance : null };
    insertByTime(car.recent, entry, (item) => item.t);
    const newestT = car.recent.at(-1).t;
    while (car.recent[0].t < newestT - RECENT_SECONDS) car.recent.shift();
  }

  const x = toNum(data.gpsX);
  const y = toNum(data.gpsY);
  const speed = toNum(data.speed);
  const hasPosition = data.fix === true && Number.isFinite(x) && Number.isFinite(y);
  // Map points are [x, y, current, speed, timestamp]. Speed and timestamp are null when
  // missing (and missing in laps saved before they were added)
  const pointCurrent = Number.isFinite(current) ? current : 0;
  const pointSpeed = Number.isFinite(speed) ? speed : null;
  const point = [x, y, pointCurrent, pointSpeed, pointTime];
  const trackPoint = [x, y, pointTime];
  if (hasPosition) {
    insertByTime(car.track, trackPoint, (entry) => entry[2]);
    if (car.track.length > TRACK_POINTS) car.track.shift();
    insertByTime(car.trail, point, (entry) => entry[4]);
    if (car.trail.length > TRAIL_POINTS) car.trail.shift();
  }

  if (running && car.lap && t >= car.lap.startT) {
    if (Number.isFinite(current)) car.lap.currents.push(current);
    if (hasPosition) insertByTime(car.lap.points, point, (entry) => entry[4]);
  } else if (running && hasPosition) {
    // A late packet from before the current lap started fills in the map of the lap it
    // was recorded in (if that lap still has its map points)
    const lap = car.laps.find((rec) => rec.points && isDuringLap(rec, t));
    if (lap) insertByTime(lap.points, point, (entry) => entry[4]);
  }

  return hasPosition ? trackPoint : null;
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
  const miles = lapMiles(car);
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
