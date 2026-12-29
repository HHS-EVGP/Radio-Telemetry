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
  updateMetrics(carId, data, late);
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
  // A different race started (or the page just opened), so the race time of the newest data is unknown
  if ((data.raceStartedAt ?? null) !== race.startedAt) {
    race.startedAt = data.raceStartedAt ?? null;
    Object.values(cars).forEach((car) => { car.dataT = null; });
  }

  for (const [carId, timing] of Object.entries(data.cars ?? {})) {
    setText(carId + "laps", timing.laps);
    setText(carId + "lapTime", timing.lapTime);
    setText(carId + "lastLapTime", timing.lastLapTime);
    setText(carId + "paceLastLap", timing.lastLapTime);
    setText(carId + "fastestLapTime", timing.fastestLapTime);

    const car = carState(carId);
    const lapsBefore = car.lapCount;
    const lapMoved = applyCarTiming(carId, timing);
    // The server marked an auto lap (the lap buttons are disabled while auto lapping is on).
    // The lap sound is played by page.js
    if (car.autoLap.enabled && lapsBefore != null && timing.laps === lapsBefore + 1) {
      flashLapButton(carId);
    }
    if (lapMoved) drawMap(carId);
    renderMetrics(carId);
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
    for (const [carId, { packet, age, raceStartedAt, raceSeconds }] of Object.entries(latest)) {
      const car = carState(carId);
      // Keep a live packet that arrived during the request
      if (car.lastPacket !== (before[carId] ?? null)) continue;

      car.lastReceived = Math.max(car.lastReceived ?? 0, Date.now() - age * 1000);
      car.lastPacket = packet;
      showReadings(carId, packet);
      updateGauges(carId, packet);
      addAccelPoint(carId, packet);
      drawAccelChart(carId);
      updateMetrics(carId, packet);
      // The race time the packet arrived, not the time now
      car.dataT = raceStartedAt === race.startedAt ? raceSeconds : null;
      renderMetrics(carId);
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
