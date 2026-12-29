// The diagnostics page (/diagnostic): every raw value from each car with a status for each,
// the health of the radio link (packet rate, late packets, gaps), and the base station
// (server events, station.py, and the database through /api/diagnostic)

//// Fields ////
// Every field the receiver sends, in the order of DATA_FIELDS in station.py, with its unit and
// an optional check that returns a warning for a value that came through but looks wrong.
// Fields that aren't listed here are added to the end of the table when they show up
const DIAG_FIELDS = {
  id: { unit: "" },
  timestamp: { unit: "s", check: (value) => value < 1e9 ? "Car clock hasn't been set from GPS time" : null },
  ampHrs: { unit: "Ah" },
  voltage: { unit: "V" },
  current: { unit: "A" },
  speed: { unit: "mph" },
  distance: { unit: "mi" },
  wattHrs: { unit: "Wh" },
  restVoltage: { unit: "V" },
  resistance: { unit: "Ω" },
  fix: { unit: "", check: (value) => value === true ? null : "No GPS fix" },
  gpsX: { unit: "m" },
  gpsY: { unit: "m" },
  throttle: { unit: "0-1000", check: (value) => pedalCheck(value) },
  brake: { unit: "0-1000", check: (value) => pedalCheck(value) },
  motorTemp: { unit: "°C", check: (value) => tempCheck(value) },
  batt1: { unit: "°C", check: (value) => tempCheck(value) },
  batt2: { unit: "°C", check: (value) => tempCheck(value) },
  batt3: { unit: "°C", check: (value) => tempCheck(value) },
  batt4: { unit: "°C", check: (value) => tempCheck(value) },
  ambientTemp: { unit: "°C", check: (value) => tempCheck(value) },
  roll: { unit: "°" },
  pitch: { unit: "°" },
  heading: { unit: "°", check: (value) => value < 0 || value > 360 ? "Outside 0 to 360°" : null },
  altitude: { unit: "m" },
  accelX: { unit: "m/s²" },
  accelY: { unit: "m/s²" },
  accelZ: { unit: "m/s²" },
};

function tempCheck(value) {
  return value < DISCONNECTED_TEMP ? `Below ${DISCONNECTED_TEMP} °C, the sensor may be unplugged` : null;
}

function pedalCheck(value) {
  return value < 0 || value > PEDAL_SCALE * 100 ? `Outside 0 to ${PEDAL_SCALE * 100}` : null;
}

// A value counts as valid if it came through: not null (NAN on the car) or missing
function isValidValue(value) {
  if (typeof value === "number") return Number.isFinite(value);
  return value != null && value !== "";
}

// Raw value as text. Long decimals are cut to 4 places, the rest is shown as received. The
// timestamp always shows 4 places so its width doesn't change
function formatRaw(value, name) {
  if (value === undefined) return "not sent";
  if (name === "timestamp" && Number.isFinite(value)) return value.toFixed(4);
  if (typeof value === "number" && !Number.isInteger(value)) return String(Number(value.toFixed(4)));
  return String(value);
}


//// Per car state ////
const diagCars = {};

function newDiagCar() {
  return {
    lastPacket: null, // The newest live packet
    lastReceived: null, // Date.now() of the last packet
    startedAt: Date.now(), // When the counts started (page opened or reset)
    total: 0,
    late: 0,
    perSecond: new Map(), // Whole Date.now() second -> {all, late}
    gaps: [], // {at: car time before the gap, seconds, missing, filled}, oldest first
    gapCount: 0,
    longestGap: null,
    deepestLate: null, // Furthest a late packet was behind the newest one, in seconds
    clockOffset: null, // Browser time minus car time when the newest packet arrived
    clockJumps: 0, // Live packets with a car time before the previous one
    fields: new Map(), // Field name -> field state (newField)
  };
}

function diagCar(carId) {
  diagCars[carId] ??= newDiagCar();
  return diagCars[carId];
}

function newField(name) {
  return {
    name,
    check: DIAG_FIELDS[name]?.check ?? null,
    unit: DIAG_FIELDS[name]?.unit ?? "",
    history: [], // [Date.now(), valid] for every packet (late ones too)
    values: [], // [Date.now(), number] from live packets, for the sparkline
    value: undefined, // Latest live value
    changedAt: null,
    row: null, // Table cells, from addFieldRow
  };
}

function fieldState(carId, name) {
  const car = diagCar(carId);
  if (!car.fields.has(name)) {
    const field = newField(name);
    car.fields.set(name, field);
    addFieldRow(carId, field);
  }
  return car.fields.get(name);
}


//// Packets ////
function handlePacket(data) {
  const carId = data.id;
  if (!CAR_IDS.includes(carId)) return;
  const car = diagCar(carId);
  const now = Date.now();
  const late = data.late === true; // Marked by the car
  const timestamp = toNum(data.timestamp);
  const newest = toNum(car.lastPacket?.timestamp);

  car.total++;
  if (late) car.late++;
  car.lastReceived = now;
  const second = Math.floor(now / 1000);
  const counts = car.perSecond.get(second) ?? { all: 0, late: 0 };
  counts.all++;
  if (late) counts.late++;
  car.perSecond.set(second, counts);

  if (late) {
    // The page may not have gotten a live packet yet, or the car's clock wasn't set
    if (Number.isFinite(newest - timestamp)) car.deepestLate = Math.max(car.deepestLate ?? 0, newest - timestamp);
    // A late packet that falls in a gap fills it in
    const gap = car.gaps.find((item) => timestamp > item.at && timestamp < item.at + item.seconds);
    if (gap) gap.filled++;
  } else {
    if (Number.isFinite(timestamp) && Number.isFinite(newest)) {
      const step = timestamp - newest;
      if (step > GAP_SECONDS) addGap(car, newest, step);
      if (step < 0) car.clockJumps++;
    }
    car.lastPacket = data;
    car.clockOffset = Number.isFinite(timestamp) ? now / 1000 - timestamp : null;
  }

  // Every listed field, plus any field the car sends that isn't listed
  const names = new Set([...Object.keys(DIAG_FIELDS), ...Object.keys(data)]);
  names.delete("late"); // Counted above, and always false in the live values
  for (const name of names) {
    const field = fieldState(carId, name);
    const value = data[name];
    field.history.push([now, isValidValue(value)]);
    if (late) continue;
    if (value !== field.value) field.changedAt = now;
    field.value = value;
    if (typeof value === "number" && Number.isFinite(value)) field.values.push([now, value]);
    if (field.row) field.row.value.textContent = formatRaw(value, name);
  }

  blinkLiveDot(carId);
}

function addGap(car, at, seconds) {
  car.gapCount++;
  car.longestGap = Math.max(car.longestGap ?? 0, seconds);
  car.gaps.push({ at, seconds, missing: Math.max(0, Math.round(seconds * PACKET_RATE) - 1), filled: 0 });
  // Older gaps are kept a while so their backlog can still fill them in
  if (car.gaps.length > GAP_LIST_LENGTH * 4) car.gaps.shift();
}

function resetCar(carId) {
  const car = diagCar(carId);
  const fresh = newDiagCar();
  // Keep the newest packet so the next one can still be checked for a gap, and keep the table rows
  fresh.lastPacket = car.lastPacket;
  fresh.lastReceived = car.lastReceived;
  fresh.clockOffset = car.clockOffset;
  fresh.fields = car.fields;
  for (const field of car.fields.values()) {
    field.history = [];
    field.values = [];
  }
  diagCars[carId] = fresh;
  renderCar(carId);
}


//// Rendering ////
// "now", "12 s", "3 min", or "1.5 h"
function formatAge(seconds) {
  if (!Number.isFinite(seconds)) return "—";
  if (seconds < 1) return "now";
  if (seconds < 120) return `${Math.round(seconds)} s`;
  if (seconds < 7200) return `${Math.round(seconds / 60)} min`;
  return `${(seconds / 3600).toFixed(1)} h`;
}

function formatCarTime(timestamp) {
  if (!Number.isFinite(timestamp)) return "—";
  return new Date(timestamp * 1000).toLocaleTimeString([], { hour12: false });
}

function setDot(elem, tone, title) {
  if (!elem) return;
  setTone(elem, BG_TONES, tone);
  elem.title = title ?? "";
}

// Packets received in the last `seconds` whole seconds (not counting the current one)
function recentCounts(car, seconds) {
  const now = Math.floor(Date.now() / 1000);
  let all = 0;
  let late = 0;
  for (let second = now - seconds; second < now; second++) {
    const counts = car.perSecond.get(second);
    if (!counts) continue;
    all += counts.all;
    late += counts.late;
  }
  return { all, late };
}

function renderCar(carId) {
  const car = diagCar(carId);
  const now = Date.now();
  setLivePill(carId, ...liveStatus(car.lastReceived));

  // Drop history older than the charts show
  const oldestSecond = Math.floor(now / 1000) - RATE_HISTORY_SECONDS - 1;
  for (const second of car.perSecond.keys()) {
    if (second < oldestSecond) car.perSecond.delete(second);
  }

  // The packet rate over the last few seconds, so it settles quickly after a change
  const rateSeconds = Math.min(5, Math.max(1, Math.floor((now - car.startedAt) / 1000)));
  const rate = recentCounts(car, rateSeconds).all / rateSeconds;
  setNum(carId + "rate", car.total ? rate : NaN, 1);
  setTone(document.getElementById(carId + "rate"), TEXT_TONES, car.total ? (rate >= PACKET_RATE * 0.8 ? "green" : rate > 0 ? "amber" : "red") : null);
  setText(carId + "rateNote", `car sends ${PACKET_RATE}/s`);

  setText(carId + "received", car.total);
  setText(carId + "receivedNote", `since ${new Date(car.startedAt).toLocaleTimeString([], { hour12: false })}`);

  setNum(carId + "latePct", car.total ? car.late / car.total * 100 : NaN, 1);
  const deepest = car.deepestLate != null ? `, up to ${formatAge(car.deepestLate)} behind` : "";
  setText(carId + "lateNote", `${car.late} packets${deepest}`);

  const age = car.lastReceived != null ? (now - car.lastReceived) / 1000 : NaN;
  setNum(carId + "lastAge", age, 1);
  setTone(document.getElementById(carId + "lastAge"), TEXT_TONES, Number.isFinite(age) ? levelTone(age, STALE_SECONDS, OFFLINE_SECONDS) : null);
  setText(carId + "lastAgeNote", car.lastPacket ? `car time ${formatCarTime(toNum(car.lastPacket.timestamp))}` : "");

  setNum(carId + "longestGap", car.longestGap, 1);
  setText(carId + "gapNote", `${car.gapCount} gaps over ${GAP_SECONDS} s`);

  setNum(carId + "clockOffset", car.clockOffset, 1);
  const jumps = car.clockJumps ? `, ${car.clockJumps} jump${car.clockJumps === 1 ? "" : "s"} back` : "";
  setText(carId + "clockNote", `browser minus car clock${jumps}`);

  setText(carId + "onTimeCount", car.total - car.late);
  setText(carId + "lateCount", car.late);

  drawRateChart(carId);
  drawLatePie(carId);
  renderGaps(carId);
  renderFields(carId);
}

function renderGaps(carId) {
  const body = document.getElementById(carId + "gaps");
  if (!body) return;
  const gaps = diagCar(carId).gaps.slice(-GAP_LIST_LENGTH).reverse();
  if (!gaps.length) {
    body.innerHTML = `<tr><td colspan="3" class="py-3 text-center font-sans text-muted">No gaps yet</td></tr>`;
    return;
  }
  body.innerHTML = gaps.map((gap) => {
    // Packets around the gap's edges can land in it too, so the count can pass the number missed
    const filled = Math.min(gap.filled, gap.missing);
    const share = gap.missing ? filled / gap.missing : 1;
    const tone = share >= 0.95 ? "text-good" : share > 0 ? "text-warn" : "text-muted";
    return `<tr><td>${formatCarTime(gap.at)}</td><td>${gap.seconds.toFixed(1)} s</td>` +
      `<td class="${tone}">${filled} of ${gap.missing}</td></tr>`;
  }).join("");
}

// Status dot color and its explanation for one field
function fieldStatus(car, field, recent) {
  if (!car.lastPacket) return [null, "No packets yet"];
  if (!(field.name in car.lastPacket)) return ["red", "Not in the latest packet"];
  const valid = recent.filter(([, ok]) => ok).length;
  if (!isValidValue(field.value)) {
    if (!valid) return ["red", `Missing (null) in every packet for the last ${FIELD_HISTORY_SECONDS} s`];
    return ["amber", "Missing (null) in the latest packet"];
  }
  const warning = field.check?.(field.value);
  if (warning) return ["amber", warning];
  if (valid < recent.length) return ["amber", `Missing in ${recent.length - valid} of the last ${recent.length} packets`];
  return ["green", "Coming through"];
}

function renderFields(carId) {
  const car = diagCar(carId);
  const now = Date.now();
  const since = now - FIELD_HISTORY_SECONDS * 1000;

  for (const field of car.fields.values()) {
    while (field.history.length && field.history[0][0] < since) field.history.shift();
    while (field.values.length && field.values[0][0] < since) field.values.shift();
    if (!field.row) continue;

    const [tone, reason] = fieldStatus(car, field, field.history);
    setDot(field.row.dot, tone, reason);
    field.row.name.title = reason;

    const valid = field.history.filter(([, ok]) => ok).length;
    field.row.valid.textContent = field.history.length ? `${Math.round(valid / field.history.length * 100)}%` : "—";
    field.row.changed.textContent = field.changedAt != null ? formatAge((now - field.changedAt) / 1000) : "—";
    field.row.spark.innerHTML = sparkline(field.values, since, now);
  }
}

function addFieldRow(carId, field) {
  const body = document.getElementById(carId + "fields");
  if (!body) return;
  const row = document.createElement("tr");
  row.innerHTML = `<td><span class="status-dot"></span></td>` +
    `<td class="font-mono text-xs">${field.name}</td>` +
    `<td class="num text-right font-semibold">—</td>` +
    `<td class="text-xs text-muted">${field.unit}</td>` +
    `<td class="num text-right text-xs">—</td>` +
    `<td class="num text-right text-xs text-muted">—</td>` +
    `<td class="max-sm:hidden"><svg viewBox="0 0 100 20" preserveAspectRatio="none" class="h-5 w-24"></svg></td>`;
  const cells = row.querySelectorAll("td");
  field.row = {
    dot: cells[0].firstChild,
    name: cells[1],
    value: cells[2],
    valid: cells[4],
    changed: cells[5],
    spark: cells[6].firstChild,
  };
  body.append(row);
}

// A small line of the field's values over the last FIELD_HISTORY_SECONDS
function sparkline(values, since, now) {
  if (values.length < 2) return "";
  let min = Infinity;
  let max = -Infinity;
  for (const [, value] of values) {
    min = Math.min(min, value);
    max = Math.max(max, value);
  }
  const span = max - min;
  const points = values.map(([time, value]) => {
    const x = (time - since) / (now - since) * 100;
    const y = span > 0 ? 18 - (value - min) / span * 16 : 10; // A value that doesn't change is a flat line in the middle
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  return `<polyline points="${points.join(" ")}" fill="none" stroke="var(--car)" stroke-width="1.5" vector-effect="non-scaling-stroke" stroke-linejoin="round" />`;
}


//// Charts ////
function drawRateChart(carId) {
  const svg = document.getElementById(carId + "rateChart");
  if (!svg || !svg.clientWidth) return;
  const car = diagCar(carId);
  const width = svg.clientWidth;
  const height = svg.clientHeight;
  svg.setAttribute("viewBox", `0 0 ${width} ${height}`);

  const left = 28;
  const right = 8;
  const top = 8;
  const bottom = 20;
  const plotW = width - left - right;
  const plotH = height - top - bottom;
  const nowSecond = Math.floor(Date.now() / 1000);
  const firstSecond = Math.floor(car.startedAt / 1000);

  // Whole seconds since the counts started, up to RATE_HISTORY_SECONDS back
  const seconds = [];
  for (let second = nowSecond - RATE_HISTORY_SECONDS; second < nowSecond; second++) {
    if (second >= firstSecond) seconds.push(second);
  }
  const counts = seconds.map((second) => car.perSecond.get(second) ?? { all: 0, late: 0 });
  const peak = Math.max(PACKET_RATE * 1.5, ...counts.map((count) => count.all));
  const maxRate = Math.ceil(peak / 5) * 5;
  const x = (second) => left + (second - (nowSecond - RATE_HISTORY_SECONDS)) / RATE_HISTORY_SECONDS * plotW;
  const y = (rate) => top + plotH - rate / maxRate * plotH;

  let out = "";
  for (const fraction of [0, 0.5, 1]) {
    const rate = maxRate * fraction;
    out += `<line x1="${left}" x2="${width - right}" y1="${y(rate)}" y2="${y(rate)}" stroke="var(--chart-grid)" />`;
    out += `<text x="${left - 5}" y="${y(rate)}" text-anchor="end" dominant-baseline="middle" fill="currentColor" font-size="10">${Math.round(rate)}</text>`;
  }
  for (let ago = RATE_HISTORY_SECONDS; ago >= 0; ago -= 30) {
    const label = ago ? `-${formatClock(ago)}` : "now";
    out += `<text x="${x(nowSecond - ago)}" y="${height - 5}" text-anchor="${ago === RATE_HISTORY_SECONDS ? "start" : ago ? "middle" : "end"}" fill="currentColor" font-size="10">${label}</text>`;
  }
  out += `<line x1="${left}" x2="${width - right}" y1="${y(PACKET_RATE)}" y2="${y(PACKET_RATE)}" stroke-width="1.5" stroke-dasharray="5 4" class="stroke-slate-400 dark:stroke-slate-500" />`;

  if (seconds.length > 1) {
    const line = (key) => seconds.map((second, index) => `${x(second).toFixed(1)},${y(counts[index][key]).toFixed(1)}`).join(" ");
    out += `<polyline points="${line("late")}" fill="none" stroke-width="1.5" stroke-linejoin="round" class="stroke-amber-500" />`;
    out += `<polyline points="${line("all")}" fill="none" stroke-width="2" stroke-linejoin="round" stroke="var(--car)" />`;
  } else {
    out += `<text x="${left + plotW / 2}" y="${top + plotH / 2}" text-anchor="middle" dominant-baseline="middle" fill="currentColor" font-size="12">Collecting…</text>`;
  }
  svg.innerHTML = out;
}

// Pie slice from fraction `from` to `to` of the way around, starting at the top
function pieSlice(from, to, radius) {
  const point = (fraction) => {
    const angle = fraction * 2 * Math.PI - Math.PI / 2;
    return `${(radius * Math.cos(angle)).toFixed(2)} ${(radius * Math.sin(angle)).toFixed(2)}`;
  };
  const large = to - from > 0.5 ? 1 : 0;
  return `M0 0 L${point(from)} A${radius} ${radius} 0 ${large} 1 ${point(to)} Z`;
}

function drawLatePie(carId) {
  const svg = document.getElementById(carId + "latePie");
  if (!svg) return;
  const car = diagCar(carId);
  const radius = 46;
  const ring = `<circle r="27" class="fill-white dark:fill-slate-900" />`;

  if (!car.total) {
    svg.innerHTML = `<circle r="${radius}" class="fill-slate-200 dark:fill-slate-800" />${ring}` +
      `<text text-anchor="middle" dominant-baseline="middle" class="fill-slate-500 text-[9px] dark:fill-slate-400">No packets</text>`;
    return;
  }

  const lateShare = car.late / car.total;
  let out = "";
  // A full circle can't be drawn as an arc, so a slice that is all or nothing is a circle
  if (lateShare <= 0) out += `<circle r="${radius}" class="fill-emerald-500" />`;
  else if (lateShare >= 1) out += `<circle r="${radius}" class="fill-amber-500" />`;
  else {
    out += `<path d="${pieSlice(0, 1 - lateShare, radius)}" class="fill-emerald-500" />`;
    out += `<path d="${pieSlice(1 - lateShare, 1, radius)}" class="fill-amber-500" />`;
  }
  out += ring;
  out += `<text y="-3" text-anchor="middle" dominant-baseline="middle" class="num fill-current text-[15px] font-bold">${((1 - lateShare) * 100).toFixed(0)}%</text>`;
  out += `<text y="11" text-anchor="middle" dominant-baseline="middle" class="fill-slate-500 text-[8px] dark:fill-slate-400">on time</text>`;
  svg.innerHTML = out;
}


//// Base station ////
let lastTiming = null;
const timingTimes = []; // performance.now() of recent timing events, for their rate
let health = null; // Latest /api/diagnostic response
let healthError = null;
let healthAt = null;

async function loadHealth() {
  try {
    health = await fetchJson("/api/diagnostic");
    healthError = null;
  } catch (err) {
    healthError = err.message;
  }
  healthAt = new Date();
  renderHealth();
}

function setHealth(id, text, tone, note) {
  setText(id, text);
  setDot(document.getElementById(id + "Dot"), tone, note);
  setText(id + "Note", note || "\u00a0"); // A non-breaking space keeps the line's height
  const noteElem = document.getElementById(id + "Note");
  if (noteElem) noteElem.title = note ?? "";
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return "—";
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function renderHealth() {
  const now = performance.now();
  while (timingTimes.length && timingTimes[0] < now - 5000) timingTimes.shift();
  const streamOpen = eventSource?.readyState === EventSource.OPEN && now - lastEventAt < STREAM_TIMEOUT_SECONDS * 1000;
  const timingRate = timingTimes.length / 5;
  setHealth("streamHealth", streamOpen ? "Connected" : "Reconnecting", streamOpen ? (timingRate > 0 ? "green" : "amber") : "red",
    `${timingRate.toFixed(1)} timing events/s`);

  if (lastTiming) {
    const message = receiverMessage(lastTiming.receiver);
    setHealth("receiverHealth", message ? (lastTiming.receiver ? "Error" : "Not running") : "Running", message ? "red" : "green",
      message ?? "Receiver connected, no errors");
    const serverError = lastTiming.serverError;
    setHealth("serverHealth", serverError ? "Error" : "OK", serverError ? "red" : "green", serverError ?? `Race ${lastTiming.status.toLowerCase()}`);
  }

  setText("healthUpdated", healthAt ? `Checked ${healthAt.toLocaleTimeString([], { hour12: false })}` : "—");
  const db = health?.database;
  if (healthError) setHealth("databaseHealth", "Unknown", "red", healthError);
  else if (db && !db.exists) setHealth("databaseHealth", "Missing", "red", db.error);
  else if (db?.error) setHealth("databaseHealth", "Error", "red", db.error);
  else if (db) setHealth("databaseHealth", "OK", "green", `${formatBytes(db.size)} on disk`);
  if (health) setText("dbRecentSeconds", health.dbRecentSeconds);

  for (const carId of CAR_IDS) renderDbCar(carId, db?.cars?.[carId]);
}

// One car's row in the database table. The newest row is compared to the newest packet this
// page got in car time, so it works even if the car's clock is off
function renderDbCar(carId, dbCar) {
  const car = diagCar(carId);
  const pageRecent = recentCounts(car, FIELD_HISTORY_SECONDS).all;
  setText(carId + "pageRecent", car.total ? pageRecent : "—");
  if (!dbCar) return;

  setText(carId + "dbRows", dbCar.rows?.toLocaleString() ?? "—");
  setText(carId + "dbNewest", formatCarTime(dbCar.newest));
  setText(carId + "dbRecent", dbCar.recent ?? "—");

  const live = toNum(car.lastPacket?.timestamp);
  const behind = Number.isFinite(live) && dbCar.newest != null ? live - dbCar.newest : NaN;
  setText(carId + "dbBehind", Number.isFinite(behind) ? formatAge(Math.max(0, behind)) : "—");

  const receiving = car.lastReceived != null && Date.now() - car.lastReceived < OFFLINE_SECONDS * 1000;
  let tone = null;
  let reason = "No packets on this page to compare with";
  if (dbCar.error) [tone, reason] = ["red", dbCar.error];
  else if (receiving && !(behind <= OFFLINE_SECONDS)) [tone, reason] = ["red", "Packets are arriving but aren't being saved"];
  else if (receiving && behind > STALE_SECONDS + DIAGNOSTIC_POLL_SECONDS) [tone, reason] = ["amber", "The database is behind the live packets"];
  else if (receiving) [tone, reason] = ["green", "Saving packets"];
  setDot(document.getElementById(carId + "dbDot"), tone, reason);
}


//// Page setup ////
function renderAll() {
  CAR_IDS.forEach(renderCar);
  renderHealth();
}

pageHooks.telemetry = handlePacket;
pageHooks.timing = (data) => {
  lastTiming = data;
  timingTimes.push(performance.now());
};
pageHooks.theme = renderAll;

document.addEventListener("DOMContentLoaded", () => {
  for (const carId of CAR_IDS) {
    for (const name of Object.keys(DIAG_FIELDS)) fieldState(carId, name);
  }
  document.querySelectorAll("[data-reset]").forEach((button) => {
    button.addEventListener("click", () => resetCar(button.dataset.reset));
  });

  renderAll();
  loadHealth();
  setInterval(renderAll, 500);
  setInterval(loadHealth, DIAGNOSTIC_POLL_SECONDS * 1000);
  window.addEventListener("resize", () => CAR_IDS.forEach(drawRateChart));
});
