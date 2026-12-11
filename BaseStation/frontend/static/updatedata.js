let eventSource = null;
let lastEventAt = 0; // performance.now() of the last event from the server

//// Telemetry ////
// Function to update the page when new data comes
function updateDashboard(data, carId) {
  // Hide server warning since we got a live event
  showServerWarn(false);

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

// The live pill holds the blinking dot, so only its text span is replaced
function setLivePill(carId, text, tone) {
  setText(carId + "liveText", text);
  setTone(document.getElementById(carId + "live"), PILL_TONES, tone);
}

function blinkLiveDot(carId) {
  const dot = document.getElementById(carId + "liveDot");
  if (!dot) return;
  dot.classList.remove("blink");
  void dot.offsetWidth; // Reading the layout restarts the animation if it's still running
  dot.classList.add("blink");
}

function updateLiveStatus() {
  for (const [carId, car] of Object.entries(cars)) {
    if (car.lastReceived == null) {
      setLivePill(carId, "No data", "gray");
      continue;
    }
    const age = (Date.now() - car.lastReceived) / 1000;
    if (age < STALE_SECONDS) setLivePill(carId, "Live", "green");
    else if (age < OFFLINE_SECONDS) setLivePill(carId, `Stale ${Math.round(age)}s`, "amber");
    else setLivePill(carId, "Offline", "red");
  }
}


//// Warnings in the top bar ////
function showServerWarn(show) {
  const serverWarn = document.getElementById("serverWarn");
  if (serverWarn) serverWarn.hidden = !show;
  // The receiver status and server errors come through the server, so they're unknown while it's offline
  if (show) {
    showReceiverWarn(null);
    showServerErrorWarn(null);
  }
}

// Shows message in a warning (or hides it if message is null). The title shows it in full if it's truncated
function showWarn(id, message) {
  const warn = document.getElementById(id);
  if (!warn) return;
  warn.hidden = message == null;
  warn.title = message ?? "";
  setText(`${id}Text`, message);
}

function showReceiverWarn(message) {
  showWarn("receiverWarn", message);
}

function showServerErrorWarn(message) {
  showWarn("serverErrorWarn", message);
}

// status is {error: message or null} from station.py, or null if station.py isn't running
function updateReceiverStatus(status) {
  if (status == null) showReceiverWarn("Receiver program (station.py) isn't running");
  else if (status.error) showReceiverWarn(status.error);
  else showReceiverWarn(null);
}


//// Timing ////
const STATUS_TONES = { "Running": "green", "Paused": "amber", "Finished": "gray", "Not Started": "gray" };

function updateTiming(data) {
  // Server time
  setText("sysTime", data.sysTime);
  updateReceiverStatus(data.receiver);
  showServerErrorWarn(data.serverError ?? null);

  race.status = data.status;
  race.seconds = data.raceSeconds ?? null;
  race.receivedAt = performance.now();

  // A different race started (or the page just opened)
  if ((data.raceStartedAt ?? null) !== race.startedAt) {
    race.startedAt = data.raceStartedAt ?? null;
    resetMetrics(race.startedAt);
  }

  // Shared race info
  setPill("raceStatus", data.status, STATUS_TONES[data.status] ?? "gray");
  setText("raceTime", data.raceTime ?? "0:00.0");
  setText("raceRemaining", formatClock(RACE_SECONDS - (race.seconds ?? 0)));
  setWidth("raceProgress", (race.seconds ?? 0) / RACE_SECONDS * 100);

  const startStop = document.getElementById("raceStartStop");
  if (startStop) startStop.textContent = raceActive() ? "Stop Race" : "Start Race";

  const pauseResume = document.getElementById("racePauseResume");
  if (pauseResume) {
    pauseResume.textContent = race.status === "Paused" ? "Resume Race" : "Pause Race";
    pauseResume.disabled = !raceActive();
  }

  // Per car info
  for (const [carId, car] of Object.entries(data.cars ?? {})) {
    setText(carId + "laps", car.laps);
    setText(carId + "lapTime", car.lapTime);
    setText(carId + "lastLapTime", car.lastLapTime);
    setText(carId + "paceLastLap", car.lastLapTime);
    setText(carId + "fastestLapTime", car.fastestLapTime);
    updateLaps(carId, car.laps, car.lastLapAt);
  }
}


//// Race control ////
// Show the race controls if authenticated, otherwise show the access code form
function showControls(authed) {
  document.querySelectorAll(".raceControls").forEach((elem) => {
    elem.style.display = authed ? "" : "none";
  });
  const authForm = document.getElementById("authControls");
  if (authForm) authForm.style.display = authed ? "none" : "";

  // Auto lapping marks laps, so it only runs on an authenticated page
  if (authed) loadAutoLap();
  setAutoLapSync(autoLapSync);
  Object.keys(cars).forEach((carId) => setAutoLap(carId, authed && carState(carId).autoLap.enabled));
}

async function checkAuth() {
  try {
    const response = await fetch("/auth");
    const data = await response.json();
    showControls(data.authed === true);
  } catch (err) {
    console.error("Error checking authentication:", err);
  }
}

async function authenticate(code) {
  const authError = document.getElementById("authError");
  try {
    const response = await fetch("/auth", { method: "POST", body: code });
    const data = await response.json();
    if (authError) {
      authError.textContent = data.error ?? "";
      authError.style.display = data.authed ? "none" : "block";
    }
    showControls(data.authed === true);
  } catch (err) {
    console.error("Error authenticating:", err);
    alert("Unable to reach the server");
  }
}

function playLapSound() {
  const lapSound = document.getElementById("lapSound");
  // Let the sound finish rather than cutting it off or overlapping it
  if (lapSound && (lapSound.paused || lapSound.ended)) {
    lapSound.currentTime = 0;
    lapSound.play().catch((err) => console.error("Error playing lap sound:", err));
  }
}

// Send a timing command to the server. Every client gets the result through SSE
// Returns true if the command succeeded. quiet skips the alert when the server rejects the command
async function sendCommand(url, quiet = false) {
  try {
    const response = await fetch(url, { method: "POST" });
    // Server errors (500) return HTML instead of JSON, so the .catch wraps it in a json
    const data = await response.json().catch(() => ({}));
    if (response.status === 401) {
      showControls(false);
      return false;
    }
    if (!response.ok) {
      if (quiet) console.warn(data.error ?? "Command failed");
      else alert(data.error ?? "Command failed");
      return false;
    }
    updateTiming(data);
    return true;
  } catch (err) {
    console.error("Error sending command:", err);
    alert("Unable to reach the server");
    return false;
  }
}

function raceStartStop() {
  if (raceActive()) {
    if (confirm("Stop the race?")) sendCommand("/race/stop");
  } else {
    sendCommand("/race/start");
  }
}

function racePauseResume() {
  sendCommand(race.status === "Paused" ? "/race/resume" : "/race/pause");
}

// Returns true if the lap change succeeded. timestamp is the car time of the lap, or null for now
async function changeLap(carId, delta, quiet = false, timestamp = null) {
  const query = Number.isFinite(timestamp) ? `?timestamp=${timestamp}` : "";
  const ok = await sendCommand(`/laps/${carId}/${delta}${query}`, quiet);
  if (ok && delta === "plus") playLapSound();
  return ok;
}

// The car crossed its auto lap line. Quiet, because another dashboard may have marked the same crossing
// The crossing's car timestamp is sent so a late packet (filled in after a blackout) marks the lap when it happened
async function autoLap(carId, timestamp) {
  if (await changeLap(carId, "plus", true, timestamp)) flashLapButton(carId);
}


//// Page setup ////
// Fill in the page text and marks that come from config.js
function applyConfig() {
  const text = {
    raceLength: formatClock(RACE_SECONDS),
    budgetWh: BUDGET_WH,
    budgetAh: BUDGET_AH,
    vocWarning: VOC_WARNING,
    rWarning: R_WARNING,
    mapCurrentMin: String(MAP_CURRENT_MIN).replace("-", "−"),
    mapCurrentMax: MAP_CURRENT_MAX,
  };
  document.querySelectorAll("[data-config]").forEach((elem) => {
    elem.textContent = text[elem.dataset.config];
  });

  // The budget marks on the projection meters, which run to PROJECTION_MAX percent
  document.querySelectorAll("[id$='projWhMark'], [id$='projAhMark']").forEach((mark) => {
    mark.style.left = 100 / PROJECTION_MAX * 100 + "%";
  });
}

//// Theme ////
function toggleTheme() {
  const dark = document.documentElement.classList.toggle("dark");
  localStorage.setItem("theme", dark ? "dark" : "light");
  drawAllMaps();
  Object.keys(cars).forEach(drawLapChart);
}


// Connect to Server-Sent Events stream
function connectSSE() {
  if (eventSource) {
    eventSource.close();
  }

  eventSource = new EventSource("/stream");
  lastEventAt = performance.now();

  // Hide the server warning if we establish a connection
  eventSource.onopen = function () {
    showServerWarn(false);
  };

  // Update the dashboard when we get telemetry data
  eventSource.addEventListener("telemetry", function (event) {
    lastEventAt = performance.now();
    try {
      const data = JSON.parse(event.data);
      updateDashboard(data, data.id);
    } catch (err) {
      console.error("Error parsing SSE data:", err);
    }
  });

  // Update the timer when we get timing data
  eventSource.addEventListener("timing", function (event) {
    lastEventAt = performance.now();
    try {
      const data = JSON.parse(event.data);
      updateTiming(data);
    } catch (err) {
      console.error("Error parsing SSE data:", err);
    }
  });

  // Show the server warning if we lose the connection
  eventSource.onerror = function (err) {
    showServerWarn(true);
  };
}

// The server sends timing events several times a second, so a quiet stream has stalled
// without closing (which never fires onerror). Reconnect instead of showing old data
function checkStream() {
  if (performance.now() - lastEventAt < STREAM_TIMEOUT_SECONDS * 1000) return;
  console.warn("No events from the server, reconnecting");
  showServerWarn(true);
  connectSSE();
}

// Start Server-Sent Events connection
connectSSE();

document.addEventListener("DOMContentLoaded", () => {
  // Show the controls only if this client is already authenticated
  checkAuth();

  // Every car on the page gets its state, so the maps and charts can draw before data arrives
  document.querySelectorAll("canvas[id$='map']").forEach((canvas) => carState(canvas.id.slice(0, -"map".length)));

  applyConfig();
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
  setInterval(checkStream, 1000);
  setInterval(saveMetrics, 5000);
});
