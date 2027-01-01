//// Per car state ////
// The laps, strategy numbers, and battery warning are worked out by the server (race.py, strategy.py) and
// come in the timing events, so every dashboard shows the same numbers
const cars = {};

function newCarState() {
  return {
    lastPacket: null, // The newest live packet, the one on display
    lastReceived: null, // Last time we got a packet
    // [x, y, current, speed, timestamp] GPS points in time order: the server's recent points
    // (/api/track) and the ones this page received since
    points: [],
    accel: [], // [timestamp, x, y, z] acceleration in time order, for the last ACCEL_SECONDS
    // From the timing events
    lapCount: null,
    startTs: null, // Car timestamp where the race started
    lapStartTs: null, // Car timestamp where the lap in progress started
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


//// Telemetry ////
// Function to update the page when new data comes
function updateDashboard(data, carId) {
  const car = carState(carId);
  car.lastReceived = Date.now();
  blinkLiveDot(carId);

  // The car sends its newest packet first and fills in the ones it couldn't deliver
  // afterwards. Those are marked late by the car and only go into the history, the readings
  // stay on the newest packet
  const late = data.late === true;
  if (!late) {
    car.lastPacket = data;
    showReadings(carId, data);
    updateGauges(carId, data);
  }

  addAccelPoint(carId, data, late);
  drawAccelChart(carId);
  addPacketPoint(carId, data);
  updateLiveStatus();
  drawMap(carId);
}

// Show a packet's values in the elements named after its fields
function showReadings(carId, data) {
  for (const [field, decimals] of Object.entries(NUMERIC_FIELDS)) {
    let value = toNum(data[field]);
    if (field === "throttle" || field === "brake") value /= PEDAL_SCALE;
    if (TEMP_FIELDS.includes(field) && value < DISCONNECTED_TEMP) value = NaN;
    setNum(carId + field, value, decimals);
  }

  // Car clock time, null when the car has never had a GPS time
  const timestamp = toNum(data.timestamp);
  setText(carId + "timestamp", Number.isFinite(timestamp)
    ? new Date(timestamp * 1000).toLocaleTimeString([], { hour12: false })
    : "—");

  if (data.fix === true) setPill(carId + "fix", "GPS fix", "green");
  else setPill(carId + "fix", "No GPS fix", "red");
}

function updateLiveStatus() {
  for (const [carId, car] of Object.entries(cars)) {
    setLivePill(carId, ...liveStatus(car.lastReceived));
  }
}


//// Strategy ////
// Pill and text for each battery status from the server (battery_status in telemetry.py). short is for the pit board
const BATTERY_STATUSES = {
  warning: { text: "Collapse warning", short: "Battery low", tone: "red" },
  watch: { text: "Watch", short: "Battery watch", tone: "amber" },
  healthy: { text: "Healthy", short: "Battery OK", tone: "green" },
};
const BATTERY_UNKNOWN = { text: "Estimating…", short: "Battery —", tone: "gray" };

function budgetTone(percent) {
  return levelTone(percent, 100, OVER_BUDGET_PERCENT);
}

// Pace advice pill text and tone. strategy is null with no race running or no data from the car yet
function paceAdvice(strategy, lapCount) {
  if (!strategy) return ["Waiting for race", "gray"];
  if (!lapCount) return ["Waiting for first lap", "gray"];
  const diff = strategy.overTarget; // How much faster the last lap was than the target speed, in mph
  if (diff == null) return ["Measuring pace…", "gray"];

  if (Math.abs(diff) < ON_PACE_MPH) return ["On pace", "green"];
  if (diff > 0) return [`Ease off ${diff.toFixed(1)} mph`, diff > FAR_OVER_PACE_MPH ? "red" : "amber"];
  return [`Room to push ${(-diff).toFixed(1)} mph`, "green"];
}

// Show a car's strategy numbers and battery warning from a timing event
function renderStrategy(carId, timing) {
  const strategy = timing.strategy ?? {}; // Every number is missing with no strategy, so they show as dashes

  // Projections of energy and amp hours to the end of the race
  const whPercent = strategy.projectedWhPercent;
  const whTone = whPercent != null ? budgetTone(whPercent) : null;
  setNum(carId + "projWh", strategy.projectedWh, 0);
  setNum(carId + "projWhPct", whPercent, 0);
  setWidth(carId + "projWhBar", whPercent / PROJECTION_MAX * 100);
  setTone(document.getElementById(carId + "projWhBar"), BG_TONES, whTone ?? "green");
  setTone(document.getElementById(carId + "projWhPct"), TEXT_TONES, whTone);

  const ahPercent = strategy.projectedAhPercent;
  setNum(carId + "estEndAmpHrs", strategy.projectedAh, 2);
  setWidth(carId + "projAhBar", ahPercent / PROJECTION_MAX * 100);
  setTone(document.getElementById(carId + "projAhBar"), BG_TONES, budgetTone(ahPercent));

  // Last lap's power vs. what the budget allows
  const { lastLapPower, allowedPower } = strategy;
  setNum(carId + "powerLastLap", lastLapPower, 0);
  setNum(carId + "powerAllowed", allowedPower, 0);
  setWidth(carId + "powerBar", lastLapPower / POWER_MAX * 100);
  const powerMark = document.getElementById(carId + "powerMark");
  if (powerMark) {
    powerMark.style.left = toPercent(allowedPower / POWER_MAX * 100) + "%";
    powerMark.hidden = allowedPower == null;
  }
  const overPower = lastLapPower != null && allowedPower != null && lastLapPower > allowedPower * OVER_BUDGET_PERCENT / 100;
  setTone(document.getElementById(carId + "powerBar"), BG_TONES, overPower ? "red" : "green");

  // Update the speed target
  setNum(carId + "targetSpeed", strategy.targetSpeed, 1);
  setText(carId + "targetLapTime", formatLapTime(strategy.targetLapSeconds));
  setNum(carId + "targetSpeedGauge", strategy.targetSpeed, 1);
  setNum(carId + "lastLapSpeed", strategy.lastLapSpeed, 1);
  updateSpeedTarget(carId, strategy.targetSpeed); // Update the visual

  const [adviceText, adviceTone] = paceAdvice(timing.strategy, timing.laps);
  setPill(carId + "paceAdvice", adviceText, adviceTone);

  setNum(carId + "lastLapVoltage", timing.lastLapVoltage, 2);

  // Update the battery warning on the page
  const status = BATTERY_STATUSES[timing.battery] ?? BATTERY_UNKNOWN;
  setText(carId + "battStatus", status.text);
  setTone(document.getElementById(carId + "battStatus"), TEXT_TONES, status.tone);
  setPill(carId + "pitBattery", status.short, status.tone);
}


//// Timing ////
// Take a car's laps from a timing event. Returns true if the lap in progress (or the race)
// starts somewhere else, so the map needs drawing again
function applyCarTiming(carId, timing) {
  const car = carState(carId);
  const startTs = timing.startTs ?? null;
  const lapStartTs = timing.lapStartTs ?? null;
  const lapMoved = startTs !== car.startTs || lapStartTs !== car.lapStartTs;
  car.lapCount = timing.laps ?? null;
  car.startTs = startTs;
  car.lapStartTs = lapStartTs;
  return lapMoved;
}

function updateCarTiming(data) {
  for (const [carId, timing] of Object.entries(data.cars ?? {})) {
    setText(carId + "laps", timing.laps);
    setText(carId + "lapTime", formatLapTime(timing.lapSeconds));
    setText(carId + "lastLapTime", formatLapTime(timing.lastLapSeconds));
    setText(carId + "paceLastLap", formatLapTime(timing.lastLapSeconds));
    setText(carId + "fastestLapTime", formatLapTime(timing.fastestLapSeconds));

    const car = carState(carId);
    const lapsBefore = car.lapCount;
    const lapMoved = applyCarTiming(carId, timing);
    // The server marked an auto lap (the lap buttons are disabled while auto lapping is on).
    // The lap sound is played by page.js
    if (car.autoLap.enabled && lapsBefore != null && timing.laps === lapsBefore + 1) {
      flashLapButton(carId);
    }
    if (lapMoved) drawMap(carId);
    renderStrategy(carId, timing);
  }

  if (fillPending) {
    fillPending = false;
    fillReadings();
    fillMaps();
    fillAccelCharts();
  }
}


//// Filling in missed data ////
// A page that was just opened, in the background or reconnecting, gets the cars' newest packets and
// the GPS points and acceleration it missed from the server. It waits for a timing event, which says which race is
// running and where it starts
let fillPending = true;

// Show each car's newest packet, so the page matches the others even while a car is quiet
async function fillReadings() {
  const before = Object.fromEntries(Object.entries(cars).map(([carId, car]) => [carId, car.lastPacket]));
  try {
    const latest = await fetchJson("/api/latest");
    for (const [carId, { packet, age }] of Object.entries(latest)) {
      const car = carState(carId);
      // Keep a live packet that arrived during the request
      if (car.lastPacket !== (before[carId] ?? null)) continue;

      car.lastReceived = Math.max(car.lastReceived ?? 0, Date.now() - age * 1000);
      car.lastPacket = packet;
      showReadings(carId, packet);
      updateGauges(carId, packet);
      addAccelPoint(carId, packet);
      drawAccelChart(carId);
      addPacketPoint(carId, packet);
      drawMap(carId);
    }
    updateLiveStatus();
  } catch (err) {
    console.error("Error filling in the readings:", err);
  }
}

async function fillMaps() {
  await Promise.all(Object.entries(cars).map(async ([carId, car]) => {
    // During a race the map outline only covers the race
    const since = raceActive() ? car.startTs : null;
    try {
      const { points } = await fetchJson(`/api/track/${carId}` + (since != null ? `?since=${since}` : ""));
      mergeMapPoints(carId, points);
      drawMap(carId);
    } catch (err) {
      console.error("Error filling in the map:", err);
    }
  }));
}

async function fillAccelCharts() {
  await Promise.all(Object.keys(cars).map(async (carId) => {
    try {
      const { points } = await fetchJson(`/api/accel/${carId}`);
      mergeAccelPoints(carId, points);
      drawAccelChart(carId);
    } catch (err) {
      console.error("Error filling in the acceleration graph:", err);
    }
  }));
}


//// Lap control ////
// Returns true if the lap change succeeded. The lap sound is played by page.js when the lap count goes up
async function changeLap(carId, delta) {
  return sendCommand(`/laps/${carId}/${delta}`);
}


//// Auto lap settings ////
// When true, every car's auto lap line is kept at the same spot on the track
let autoLapSync = false;
// The auto lap controls and lines only show on a page with the race controls unlocked
let autoLapAuthed = false;
// The last settings from the server, to go back to when a change can't be saved
let autoLapSaved = null;
// Stops drawMap from placing (and saving) a new line again right after a save failed
let autoLapSaveFailed = false;

// Show one car's auto lap line on every other car while it's placed or dragged. The server copies the saved line
function syncAutoLapLines(carId) {
  const { line } = carState(carId).autoLap;
  for (const car of Object.values(cars)) {
    car.autoLap.line = line.map((end) => [...end]);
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

// Send a change to the auto lap settings to the server, which sends the new settings on to every dashboard.
// change only has what changed (see auto_lap_control in webserver.py), so it can't undo another dashboard's changes
async function saveAutoLap(change) {
  if (!autoLapAuthed) return;
  try {
    const response = await fetch("/autolap", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(change),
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

// The auto lap settings can only be changed on an authenticated page
function updateAutoLapControls(authed) {
  autoLapAuthed = authed;
  if (authed) {
    loadAutoLap();
  } else {
    setAutoLapSync(autoLapSync);
    Object.keys(cars).forEach((carId) => setAutoLap(carId, false));
  }
}


//// Page setup ////
pageHooks.telemetry = (data) => updateDashboard(data, data.id);
pageHooks.timing = updateCarTiming;
pageHooks.autoLap = applyAutoLap;
pageHooks.connect = () => {
  // Events may have been missed while the connection was down
  fillPending = true;
  if (autoLapAuthed) loadAutoLap();
};
pageHooks.auth = updateAutoLapControls;
pageHooks.theme = drawAllMaps;

document.addEventListener("DOMContentLoaded", () => {
  // Every car on the page gets its state, so the maps and charts can draw before data arrives
  document.querySelectorAll("canvas[id$='map']").forEach((canvas) => carState(canvas.id.slice(0, -"map".length)));

  buildSpeedTicks();
  buildCurrentLegends();
  drawAllMaps();
  Object.keys(cars).forEach(drawAccelChart);

  document.querySelectorAll("[data-auto-lap]").forEach((toggle) => {
    toggle.addEventListener("change", () => {
      const carId = toggle.dataset.autoLap;
      const hadLine = carState(carId).autoLap.line != null;
      setAutoLap(carId, toggle.checked);
      // Drawing the map places a car's first line, which already saved that it's enabled
      const placedLine = !hadLine && carState(carId).autoLap.line != null;
      if (!placedLine) saveAutoLap({ cars: { [carId]: { enabled: toggle.checked } } });
    });
  });
  document.querySelectorAll("[data-auto-lap-sync]").forEach((checkbox) => {
    checkbox.addEventListener("change", () => {
      setAutoLapSync(checkbox.checked);
      // The other cars take the line of the car whose checkbox this is
      saveAutoLap({ sync: checkbox.checked, syncFrom: checkbox.dataset.autoLapSync });
    });
  });
  Object.keys(cars).forEach(setupAutoLapDragging);
  Object.keys(cars).forEach(setupMapHover);

  window.addEventListener("resize", () => {
    drawAllMaps();
    Object.keys(cars).forEach(drawAccelChart);
  });
  // A page in the background can be slowed down or frozen by the browser
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") fillPending = true;
  });
  setInterval(updateLiveStatus, 1000);
});
