// The live dashboard (/). The top bar, race control, and server events are in page.js

//// Telemetry ////
// Function to update the page when new data comes
function updateDashboard(data, carId) {
  const car = carState(carId);
  car.lastReceived = Date.now();
  blinkLiveDot(carId);

  // The car sends its newest packet first and fills in the ones it couldn't deliver
  // afterwards. Those only go into the history, the readings stay on the newest packet
  const late = isLatePacket(car, data);
  if (!late) {
    car.lastPacket = data;
    showReadings(carId, data);
    updateGauges(carId, data);
  }

  const crossedAt = autoLapCrossing(carId, updateMetrics(carId, data, late));
  if (crossedAt !== undefined) autoLap(carId, crossedAt);
  renderMetrics(carId);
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


//// Timing ////
function updateCarTiming(data) {
  // A different race started (or the page just opened)
  if ((data.raceStartedAt ?? null) !== race.startedAt) {
    race.startedAt = data.raceStartedAt ?? null;
    resetMetrics(race.startedAt);
  }

  for (const [carId, car] of Object.entries(data.cars ?? {})) {
    setText(carId + "laps", car.laps);
    setText(carId + "lapTime", car.lapTime);
    setText(carId + "lastLapTime", car.lastLapTime);
    setText(carId + "paceLastLap", car.lastLapTime);
    setText(carId + "fastestLapTime", car.fastestLapTime);
    updateLaps(carId, car.laps, car.lastLapAt);
  }
}


//// Lap control ////
// Returns true if the lap change succeeded. timestamp is the car time of the lap, or null for now.
// The lap sound is played by page.js when the lap count goes up
async function changeLap(carId, delta, quiet = false, timestamp = null) {
  const query = Number.isFinite(timestamp) ? `?timestamp=${timestamp}` : "";
  return sendCommand(`/laps/${carId}/${delta}${query}`, quiet);
}

// The car crossed its auto lap line. Quiet, because another dashboard may have marked the same crossing
// The crossing's car timestamp is sent so a late packet (filled in after a blackout) marks the lap when it happened
async function autoLap(carId, timestamp) {
  if (await changeLap(carId, "plus", true, timestamp)) flashLapButton(carId);
}

// Auto lapping marks laps, so it only runs on an authenticated page
function updateAutoLapControls(authed) {
  if (authed) loadAutoLap();
  setAutoLapSync(autoLapSync);
  Object.keys(cars).forEach((carId) => setAutoLap(carId, authed && carState(carId).autoLap.enabled));
}


//// Page setup ////
pageHooks.telemetry = (data) => updateDashboard(data, data.id);
pageHooks.timing = updateCarTiming;
pageHooks.auth = updateAutoLapControls;
pageHooks.theme = () => {
  drawAllMaps();
  Object.keys(cars).forEach(drawLapChart);
};

document.addEventListener("DOMContentLoaded", () => {
  // Every car on the page gets its state, so the maps and charts can draw before data arrives
  document.querySelectorAll("canvas[id$='map']").forEach((canvas) => carState(canvas.id.slice(0, -"map".length)));

  buildSpeedTicks();
  buildCurrentLegends();
  Object.keys(cars).forEach(drawLapChart);
  drawAllMaps();

  document.querySelectorAll("[data-map-mode]").forEach((button) => {
    button.addEventListener("click", () => setMapMode(button.dataset.car, button.dataset.mapMode));
  });

  document.querySelectorAll("[data-auto-lap]").forEach((toggle) => {
    toggle.addEventListener("change", () => {
      setAutoLap(toggle.dataset.autoLap, toggle.checked);
      saveAutoLap();
    });
  });
  document.querySelectorAll("[data-auto-lap-sync]").forEach((checkbox) => {
    checkbox.addEventListener("change", () => {
      setAutoLapSync(checkbox.checked, checkbox.dataset.autoLapSync);
      saveAutoLap();
    });
  });
  Object.keys(cars).forEach(setupAutoLapDragging);
  Object.keys(cars).forEach(setupMapHover);

  window.addEventListener("resize", drawAllMaps);
  setInterval(updateLiveStatus, 1000);
  setInterval(saveMetrics, 5000);
});
