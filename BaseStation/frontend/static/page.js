// Shared by every page: the top bar (race clock, warnings, race control), the server-sent
// events connection, and the theme. Each page script sets the pageHooks it needs
const pageHooks = {
  telemetry: null, // (data) for each telemetry event
  timing: null, // (data) for each timing event, after the top bar is updated
  autoLap: null, // (settings) for each autoLap event (the auto lap settings changed)
  connect: null, // () when the events connection opens (or reopens, events may have been missed)
  auth: null, // (authed) when the race controls are shown or hidden
  theme: null, // () after the theme changes, to redraw canvases and charts
};

let eventSource = null;
let lastEventAt = 0; // performance.now() of the last event from the server


//// Race clock ////
// Race time comes from the timing server-sent events and is advanced locally between them
// startedAt is managed by the page scripts, so each can tell when a new race starts
const race = { status: "Not Started", seconds: null, startedAt: null, receivedAt: 0 };

function raceActive() {
  return race.status === "Running" || race.status === "Paused";
}

function raceSecondsNow() {
  if (race.seconds == null) return null;
  if (race.status !== "Running") return race.seconds; // If we're paused
  return race.seconds + (performance.now() - race.receivedAt) / 1000;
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

// The receiver warning text, from {error: message or null} from station.py, or null if station.py isn't running
function receiverMessage(status) {
  if (status == null) return "Receiver program (station.py) isn't running";
  return status.error ?? null;
}


//// Car live pills ////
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

// Live, stale, or offline from how long ago the last packet arrived (Date.now() ms, or null)
function liveStatus(lastReceived) {
  if (lastReceived == null) return ["No data", "gray"];
  const age = (Date.now() - lastReceived) / 1000;
  if (age < STALE_SECONDS) return ["Live", "green"];
  if (age < OFFLINE_SECONDS) return [`Stale ${Math.round(age)}s`, "amber"];
  return ["Offline", "red"];
}


//// Timing ////
const STATUS_TONES = { "Running": "green", "Paused": "amber", "Finished": "gray", "Not Started": "gray" };

// The top bar's share of a timing event
function updateRaceHeader(data) {
  // Server time
  setText("sysTime", data.sysTime);
  showReceiverWarn(receiverMessage(data.receiver));
  showServerErrorWarn(data.serverError ?? null);

  race.status = data.status;
  race.seconds = data.raceSeconds ?? null;
  race.receivedAt = performance.now();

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
}

function updateTiming(data) {
  updateRaceHeader(data);
  checkLapSound(data);
  pageHooks.timing?.(data); // ?.() only calls it if the page set it
}


//// Lap sound ////
// Every page plays the lap sound when a car's lap count goes up, from the lap buttons or an auto lap
const lapSoundState = { raceStartedAt: undefined, laps: {} }; // The race and each car's lap count last seen

function playLapSound() {
  const sound = document.getElementById("lapSound");
  // Let the sound finish rather than cutting it off or overlapping it
  if (sound && (sound.paused || sound.ended)) {
    sound.currentTime = 0;
    // Browsers block sound until the page has been clicked or tapped once
    sound.play().catch((err) => console.warn("Couldn't play the lap sound:", err));
  }
}

function checkLapSound(data) {
  const startedAt = data.raceStartedAt ?? null;
  // The first timing event and a new race only set the counts
  const sameRace = startedAt === lapSoundState.raceStartedAt;
  lapSoundState.raceStartedAt = startedAt;
  if (!sameRace) lapSoundState.laps = {};

  let lapAdded = false;
  for (const [carId, car] of Object.entries(data.cars ?? {})) {
    const before = lapSoundState.laps[carId];
    if (before != null && car.laps > before) lapAdded = true;
    lapSoundState.laps[carId] = car.laps;
  }
  if (sameRace && lapAdded) playLapSound();
}


//// Race control ////
// Show the race controls if authenticated, otherwise show the access code form (on pages that have it)
function showControls(authed) {
  document.querySelectorAll(".raceControls").forEach((elem) => {
    elem.style.display = authed ? "" : "none";
  });
  const authForm = document.getElementById("authControls");
  if (authForm) authForm.style.display = authed ? "none" : "";
  pageHooks.auth?.(authed);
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

// GET a JSON endpoint. Throws with the server's error message if the request failed
async function fetchJson(url) {
  const response = await fetch(url);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error ?? `Server error ${response.status}`);
  return data;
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
    accelMax: ACCEL_MAX,
    peakCurrentOk: PEAK_CURRENT_OK,
    peakCurrentHigh: PEAK_CURRENT_HIGH,
    packetRate: PACKET_RATE,
    fullThrottle: FULL_THROTTLE,
    coastPedal: COAST_PEDAL,
    brakeOn: BRAKE_ON,
    currentOn: CURRENT_ON,
    gapSeconds: GAP_SECONDS,
    fieldHistorySeconds: FIELD_HISTORY_SECONDS,
    rateHistorySeconds: RATE_HISTORY_SECONDS,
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
  pageHooks.theme?.();
}


//// Server-sent events ////
function connectSSE() {
  if (eventSource) {
    eventSource.close();
  }

  eventSource = new EventSource("/stream");
  lastEventAt = performance.now();

  // Hide the server warning if we establish a connection
  eventSource.onopen = function () {
    showServerWarn(false);
    pageHooks.connect?.();
  };

  eventSource.addEventListener("telemetry", function (event) {
    lastEventAt = performance.now();
    // Hide server warning since we got a live event
    showServerWarn(false);
    try {
      const data = JSON.parse(event.data);
      pageHooks.telemetry?.(data);
    } catch (err) {
      console.error("Error handling telemetry:", err);
    }
  });

  eventSource.addEventListener("timing", function (event) {
    lastEventAt = performance.now();
    try {
      const data = JSON.parse(event.data);
      updateTiming(data);
    } catch (err) {
      console.error("Error handling timing:", err);
    }
  });

  eventSource.addEventListener("autoLap", function (event) {
    lastEventAt = performance.now();
    try {
      pageHooks.autoLap?.(JSON.parse(event.data));
    } catch (err) {
      console.error("Error handling auto lap settings:", err);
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

// This runs before the page scripts' DOMContentLoaded handlers (it was added first), and the
// events only arrive after all of them have run
document.addEventListener("DOMContentLoaded", () => {
  applyConfig();
  connectSSE();
  // Show the controls only if this client is already authenticated
  checkAuth();
  setInterval(checkStream, 1000);
});

// Browsers allow only 6 connections to a server at once, and every open page's stream holds one.
// The old page keeps its stream until the next page loads, so with several tabs open the next page
// could wait for a free connection. Close it as soon as we start leaving
window.addEventListener("beforeunload", () => eventSource?.close());
// Coming back from the back/forward cache, the stream needs reopening
window.addEventListener("pageshow", (event) => {
  if (event.persisted) connectSSE();
});
