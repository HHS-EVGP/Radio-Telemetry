// The lap analysis page (/laps). Every lap of the race comes from the database through
// /api/laps (webserver.py), so the page has the whole race even if it was opened mid race.
// Click a lap in the chart or the table to see its map, speed and current, and pedals

//// Lap data ////
const lapCars = {};

function newLapCar() {
  return {
    laps: [], // Lap summaries (lapSummary), in lap order
    // Points of each lap by lap number: {key, points}. A lap is only loaded again when its key
    // (bounds and row count) changes, like when late packets fill it in or a lap- moves its end
    cache: new Map(),
    outline: { points: [], gap: LAP_CHART_GAP }, // GPS points from the whole race, drawn under the lap on the map (raceOutline)
    selected: null, // Number of the lap shown below the chart
    follow: true, // Keep the newest lap selected as laps finish, until another lap is picked
    hover: null, // Index of the selected lap's point under the pointer
    compare: false, // Show the most efficient lap's speed on the speed chart
    sortKey: "number", // The table's sorted column, a key of the lap summaries
    sortDescending: false,
    mapView: null,
    lapCount: null, // From the timing events, to load the laps again when it changes
    loading: false,
    reload: false, // A load was asked for while one was running
    error: null,
    loadedAt: null,
  };
}

function lapCar(carId) {
  lapCars[carId] ??= newLapCar();
  return lapCars[carId];
}

function lapKey(lap) {
  return `${lap.startTs}|${lap.endTs}|${lap.count}`;
}

async function loadLaps(carId) {
  const car = lapCar(carId);
  if (car.loading) {
    car.reload = true;
    return;
  }
  car.loading = true;
  if (!car.loadedAt) setPill(carId + "lapsStatus", "Loading…", "gray");

  try {
    const list = await fetchJson(`/api/laps/${carId}`);
    const stale = list.laps.filter((lap) => car.cache.get(lap.number)?.key !== lapKey(lap));
    if (stale.length) {
      const numbers = stale.map((lap) => lap.number).join(",");
      const data = await fetchJson(`/api/laps/${carId}/points?laps=${numbers}`);
      for (const lap of stale) {
        car.cache.set(lap.number, { key: lapKey(lap), points: data.laps[lap.number] ?? null });
      }
    }
    // Laps taken away by lap- corrections
    for (const number of car.cache.keys()) {
      if (number > list.laps.length) car.cache.delete(number);
    }

    car.laps = list.laps.map((lap) => lapSummary(lap, car.cache.get(lap.number)?.points));
    car.outline = raceOutline(car.laps);
    car.error = null;
    car.loadedAt = new Date();
  } catch (err) {
    console.error(`Error loading laps for ${carId}:`, err);
    car.error = err.message;
  } finally {
    car.loading = false;
  }

  followNewestLap(car);
  renderLapCar(carId);

  if (car.reload) {
    car.reload = false;
    loadLaps(carId);
  }
}

function percentile(values, fraction) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))];
}

// A lap's numbers from its points (columns of values in time order, or null before they load).
// lap is {number, startTs, endTs, startT, seconds, complete, count, startWh, wh, miles, avgVoltage, whAllowed, vsFit}
// from the server, which works out the energy, distance, and strategy numbers the same way for the dashboard.
// vsFit is the percent of the power the historical data fit expects
function lapSummary(lap, points) {
  const times = points?.timestamp ?? [];
  const summary = { ...lap, points: times.length ? points : null };
  if (!times.length) return summary;

  const { wh, miles } = lap;
  const hours = lap.seconds / 3600;

  // Times are weighted by the time to the next point, so missing packets don't skew the percents
  let pedalTime = 0;
  let throttleSum = 0;
  let fullTime = 0;
  let coastTime = 0;
  let brakeTime = 0;
  let brakePowerTime = 0;
  let speedSum = 0;
  let speedTime = 0;
  let regenWh = 0;
  let maxSpeed = null;
  let maxCurrent = null;
  let minVoltage = null;
  const currents = [];

  times.forEach((time, index) => {
    const next = times[index + 1];
    const dt = next != null ? clamp(next - time, 0, LAP_CHART_GAP) : 1 / PACKET_RATE;
    const throttle = toNum(points.throttle[index]) / PEDAL_SCALE;
    const brake = toNum(points.brake[index]) / PEDAL_SCALE;
    const current = toNum(points.current[index]);
    const voltage = toNum(points.voltage[index]);
    const speed = toNum(points.speed[index]);

    if (Number.isFinite(current)) {
      currents.push(current);
      maxCurrent = Math.max(maxCurrent ?? current, current);
      if (current < 0 && Number.isFinite(voltage)) regenWh -= voltage * current * dt / 3600;
    }
    if (Number.isFinite(speed)) {
      maxSpeed = Math.max(maxSpeed ?? speed, speed);
      speedSum += speed * dt;
      speedTime += dt;
    }
    if (Number.isFinite(voltage)) minVoltage = Math.min(minVoltage ?? voltage, voltage);

    if (Number.isFinite(throttle) && Number.isFinite(brake)) {
      pedalTime += dt;
      throttleSum += throttle * dt;
      if (throttle >= FULL_THROTTLE) fullTime += dt;
      if (brake > BRAKE_ON) {
        brakeTime += dt;
        if (current > CURRENT_ON) brakePowerTime += dt;
      } else if (throttle < COAST_PEDAL) {
        coastTime += dt;
      }
    }
  });

  // Average speed from the car's distance, or from the speeds if the distance is missing
  let avgSpeed = speedTime > 0 ? speedSum / speedTime : null;
  if (miles > 0 && hours > 0) avgSpeed = miles / hours;
  const power = wh != null && hours > 0 ? wh / hours : null;
  const percentOfLap = (seconds) => pedalTime > 0 ? seconds / pedalTime * 100 : null;

  return Object.assign(summary, {
    whPerMile: wh != null && miles > 0.01 ? wh / miles : null,
    avgSpeed,
    maxSpeed,
    power,
    peakCurrent: percentile(currents, 0.98),
    maxCurrent,
    minVoltage,
    regenWh,
    avgThrottle: pedalTime > 0 ? throttleSum / pedalTime : null,
    fullThrottle: percentOfLap(fullTime),
    coasting: percentOfLap(coastTime),
    braking: percentOfLap(brakeTime),
    brakePower: pedalTime > 0 ? brakePowerTime : null,
    dataPercent: lap.seconds > 0 ? Math.min(100, times.length / (lap.seconds * PACKET_RATE) * 100) : null,
  });
}

// GPS points of the whole race for the map outline, thinned out to about MAP_POINTS.
// gap is the time between kept points that breaks the line (missing data)
function raceOutline(laps) {
  const all = laps.flatMap((lap) => lapMapPoints(lap));
  const step = Math.ceil(all.length / MAP_POINTS) || 1;
  return { points: all.filter((point, index) => index % step === 0), gap: LAP_CHART_GAP * step };
}

// The lap's points that have a GPS fix, as [x, y, current, speed, timestamp, index] like the
// dashboard's map points, plus the point's index in the lap's columns. Kept on the lap once made
function lapMapPoints(lap) {
  if (!lap?.points) return [];
  if (lap.mapPoints) return lap.mapPoints;
  const { timestamp, fix, gpsX, gpsY, current, speed } = lap.points;
  lap.mapPoints = [];
  timestamp.forEach((time, index) => {
    if (!fix[index] || !Number.isFinite(gpsX[index]) || !Number.isFinite(gpsY[index])) return;
    const amps = Number.isFinite(current[index]) ? current[index] : 0;
    lap.mapPoints.push([gpsX[index], gpsY[index], amps, speed[index], time, index]);
  });
  return lap.mapPoints;
}


//// Selection ////
function findLap(car, number) {
  return car.laps.find((lap) => lap.number === number) ?? null;
}

// The newest complete lap, or the lap in progress if none have finished
function newestLap(car) {
  return car.laps.findLast((lap) => lap.complete) ?? car.laps.at(-1) ?? null;
}

function followNewestLap(car) {
  if (car.follow || !findLap(car, car.selected)) {
    car.selected = newestLap(car)?.number ?? null;
    car.hover = null;
  }
}

function selectLap(carId, number) {
  const car = lapCar(carId);
  if (!findLap(car, number)) return;
  car.selected = number;
  car.follow = number === newestLap(car)?.number;
  car.hover = null;
  renderLapCar(carId);
}

function stepLap(carId, step) {
  const car = lapCar(carId);
  const index = car.laps.findIndex((lap) => lap.number === car.selected);
  const next = car.laps[clamp(index + step, 0, car.laps.length - 1)];
  if (next) selectLap(carId, next.number);
}

// The lap still being driven (the race's last lap while it runs)
function isLapInProgress(car, lap) {
  return lap === car.laps.at(-1) && lap.endTs == null;
}


//// Rendering ////
function renderLapCar(carId) {
  const car = lapCar(carId);
  if (car.error) {
    setPill(carId + "lapsStatus", "Can't load laps", "red");
    document.getElementById(carId + "lapsStatus").title = car.error;
  } else if (car.loadedAt) {
    const time = car.loadedAt.toLocaleTimeString([], { hour12: false });
    setPill(carId + "lapsStatus", `Updated ${time}`, "gray");
    document.getElementById(carId + "lapsStatus").title = "";
  }

  drawAllLapsChart(carId);
  renderRaceSummary(carId);
  renderSelectedLap(carId);
  renderLapTable(carId);
}

// "+3.2 s" or "−1.0 s"
function formatDelta(value, decimals = 1, unit = " s") {
  if (!Number.isFinite(value)) return "—";
  const sign = value > 0 ? "+" : value < 0 ? "−" : "±";
  return sign + Math.abs(value).toFixed(decimals) + unit;
}

function fixed(value, decimals) {
  return Number.isFinite(value) ? value.toFixed(decimals) : "—";
}

function average(values) {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
}

// The complete lap that used the least energy
function bestLap(car) {
  let best = null;
  for (const lap of car.laps) {
    if (lap.complete && lap.wh != null && (best == null || lap.wh < best.wh)) best = lap;
  }
  return best;
}

function fastestLap(car) {
  let fastest = null;
  for (const lap of car.laps) {
    if (lap.complete && (fastest == null || lap.seconds < fastest.seconds)) fastest = lap;
  }
  return fastest;
}

function renderRaceSummary(carId) {
  const car = lapCar(carId);
  const complete = car.laps.filter((lap) => lap.complete);
  const withEnergy = complete.filter((lap) => lap.wh != null);
  const fastest = fastestLap(car);
  const efficient = bestLap(car);
  const inProgress = car.laps.some((lap) => isLapInProgress(car, lap));

  setText(carId + "sumLaps", car.laps.length ? complete.length : "—");
  setText(carId + "sumLapsNote", inProgress ? "plus the lap in progress" : "");
  setText(carId + "sumFastest", fastest ? formatLapTime(fastest.seconds) : "—");
  setText(carId + "sumFastestNote", fastest ? `lap ${fastest.number}` : "");
  setNum(carId + "sumEfficient", efficient?.wh, 1);
  setText(carId + "sumEfficientNote", efficient ? `lap ${efficient.number}` : "");
  setText(carId + "sumAvgTime", complete.length ? formatLapTime(average(complete.map((lap) => lap.seconds))) : "—");
  setNum(carId + "sumAvgWh", average(withEnergy.map((lap) => lap.wh)), 1);
  const perMile = average(withEnergy.filter((lap) => lap.whPerMile != null).map((lap) => lap.whPerMile));
  setText(carId + "sumAvgWhNote", perMile != null ? `per lap, ${perMile.toFixed(1)} Wh/mi` : "per lap");

  const total = car.laps.reduce((sum, lap) => sum + (lap.wh ?? 0), 0);
  setNum(carId + "sumTotalWh", car.laps.some((lap) => lap.wh != null) ? total : NaN, 0);
  setText(carId + "sumTotalWhNote", `of the ${BUDGET_WH} Wh budget`);
}

function renderSelectedLap(carId) {
  const car = lapCar(carId);
  const lap = findLap(car, car.selected);
  const index = car.laps.indexOf(lap);

  setText(carId + "selLap", lap?.number);
  document.querySelectorAll(`[data-car="${carId}"][data-lap-step]`).forEach((button) => {
    const step = Number(button.dataset.lapStep);
    button.disabled = !lap || !car.laps[index + step];
  });

  const status = document.getElementById(carId + "selStatus");
  if (status) {
    status.hidden = !lap;
    if (lap && isLapInProgress(car, lap)) setPill(carId + "selStatus", "In progress", "amber");
    else if (lap && !lap.complete) setPill(carId + "selStatus", "Partial lap", "gray");
    else if (lap) setPill(carId + "selStatus", "Complete", "green");
  }

  // Lap time compared to the fastest lap
  const fastest = fastestLap(car);
  setText(carId + "selTime", lap ? formatLapTime(lap.seconds) : "—");
  let timeNote = "";
  if (lap && fastest === lap) timeNote = "fastest lap";
  else if (lap?.complete && fastest) timeNote = `${formatDelta(lap.seconds - fastest.seconds)} vs. fastest`;
  setText(carId + "selTimeNote", timeNote);

  // Energy compared to what the budget allowed
  setNum(carId + "selWh", lap?.wh, 1);
  const overBudget = lap?.wh != null && lap.whAllowed != null && lap.wh > lap.whAllowed;
  setTone(document.getElementById(carId + "selWh"), TEXT_TONES, lap?.complete && lap.whAllowed != null ? (overBudget ? "red" : "green") : null);
  setText(carId + "selWhNote", lap?.whAllowed != null ? `of ${lap.whAllowed.toFixed(1)} Wh allowed` : "");

  setNum(carId + "selSpeed", lap?.avgSpeed, 1);
  setText(carId + "selSpeedNote", lap?.maxSpeed != null ? `top speed ${lap.maxSpeed.toFixed(1)} mph` : "");

  setNum(carId + "selWhMile", lap?.whPerMile, 1);
  setText(carId + "selWhMileNote", lap?.vsFit != null ? `${lap.vsFit.toFixed(0)}% of expected` : "");

  setNum(carId + "selPeak", lap?.peakCurrent, 0);
  const peakTone = lap?.peakCurrent != null ? levelTone(lap.peakCurrent, PEAK_CURRENT_OK, PEAK_CURRENT_HIGH) : null;
  setTone(document.getElementById(carId + "selPeak"), TEXT_TONES, peakTone);
  setText(carId + "selPeakNote", lap?.maxCurrent != null ? `98th percentile, max ${lap.maxCurrent.toFixed(0)} A` : "98th percentile");

  setNum(carId + "selPower", lap?.power, 0);
  setText(carId + "selPowerNote", lap?.miles != null ? `${lap.miles.toFixed(2)} mi lap` : "");

  setNum(carId + "selFull", lap?.fullThrottle, 0);
  setNum(carId + "selCoast", lap?.coasting, 0);
  setNum(carId + "selBraking", lap?.braking, 0);
  setNum(carId + "selBrakePower", lap?.brakePower, 1);
  setTone(document.getElementById(carId + "selBrakePower"), TEXT_TONES, lap?.brakePower > 0 ? "amber" : null);
  setNum(carId + "selAvgThrottle", lap?.avgThrottle, 0);
  setNum(carId + "selRegen", lap?.regenWh, 2);
  setNum(carId + "selMinVoltage", lap?.minVoltage, 1);
  setNum(carId + "selData", lap?.dataPercent, 0);
  setTone(document.getElementById(carId + "selData"), TEXT_TONES, lap?.dataPercent < DATA_LOW_PERCENT ? "amber" : null);

  drawLapMap(carId);
  drawTraceChart(carId);
  drawPedalChart(carId);
  drawLapHover(carId);
}

// Table cell with optional extra classes
function cell(text, classes = "") {
  return `<td class="${classes}">${text}</td>`;
}

// The laps in the table's order. Laps missing the sorted number go last in both directions
function sortedLaps(car) {
  const { sortKey, sortDescending } = car;
  return [...car.laps].sort((a, b) => {
    const aMissing = !Number.isFinite(a[sortKey]);
    const bMissing = !Number.isFinite(b[sortKey]);
    if (aMissing || bMissing) return aMissing - bMissing;
    return sortDescending ? b[sortKey] - a[sortKey] : a[sortKey] - b[sortKey];
  });
}

// Sort by a column ascending, or switch direction if it's already the sorted one
function sortLapTable(carId, key) {
  const car = lapCar(carId);
  car.sortDescending = key === car.sortKey && !car.sortDescending;
  car.sortKey = key;
  document.getElementById(carId + "lapTable").closest("table").querySelectorAll("[data-sort]").forEach((button) => {
    const header = button.closest("th");
    if (button.dataset.sort === key) header.setAttribute("aria-sort", car.sortDescending ? "descending" : "ascending");
    else header.removeAttribute("aria-sort");
  });
  renderLapTable(carId);
}

function renderLapTable(carId) {
  const body = document.getElementById(carId + "lapTable");
  if (!body) return;
  const car = lapCar(carId);
  if (!car.laps.length) {
    body.innerHTML = `<tr><td colspan="16" class="py-6 text-center font-sans text-muted">${noLapsMessage(car)}</td></tr>`;
    return;
  }

  const fastest = fastestLap(car);
  const efficient = bestLap(car);
  const best = "font-semibold text-good";
  body.innerHTML = sortedLaps(car).map((lap) => {
    const selected = lap.number === car.selected ? "bg-slate-100 dark:bg-slate-800" : "";
    const overBudget = lap.wh != null && lap.whAllowed != null && lap.wh > lap.whAllowed;
    let whClass = overBudget && lap.complete ? "text-bad" : "";
    if (lap === efficient) whClass = best;
    const peakTone = lap.peakCurrent != null ? levelTone(lap.peakCurrent, PEAK_CURRENT_OK, PEAK_CURRENT_HIGH) : null;
    let label = String(lap.number);
    if (isLapInProgress(car, lap)) label += ` <span class="pill pill-amber font-sans">in progress</span>`;
    else if (!lap.complete) label += ` <span class="pill pill-gray font-sans">partial</span>`;

    return `<tr data-lap="${lap.number}" class="cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800/50 ${selected}">` +
      cell(label, "font-semibold") +
      cell(formatLapTime(lap.seconds), lap === fastest ? best : "") +
      cell(fixed(lap.wh, 1), whClass) +
      cell(fixed(lap.whAllowed, 1), "text-muted") +
      cell(fixed(lap.whPerMile, 1)) +
      cell(lap.vsFit != null ? lap.vsFit.toFixed(0) + "%" : "—") +
      cell(fixed(lap.avgSpeed, 1)) +
      cell(fixed(lap.maxSpeed, 1)) +
      cell(fixed(lap.peakCurrent, 0), lap.peakCurrent != null ? TEXT_TONES[peakTone] : "") +
      cell(fixed(lap.power, 0)) +
      cell(fixed(lap.regenWh, 2)) +
      cell(lap.fullThrottle != null ? lap.fullThrottle.toFixed(0) + "%" : "—") +
      cell(lap.coasting != null ? lap.coasting.toFixed(0) + "%" : "—") +
      cell(lap.braking != null ? lap.braking.toFixed(0) + "%" : "—") +
      cell(fixed(lap.minVoltage, 1)) +
      cell(lap.dataPercent != null ? lap.dataPercent.toFixed(0) + "%" : "—", lap.dataPercent < DATA_LOW_PERCENT ? "text-warn" : "") +
      `</tr>`;
  }).join("");
}

function noLapsMessage(car) {
  if (car.error) return "Can't load the laps from the database";
  if (car.loading || !car.loadedAt) return "Loading laps…";
  return "No race yet. Laps show up here once a race is started";
}


//// Every lap chart ////
// Size an svg's viewBox to its size on screen, so the text isn't stretched. Returns [width, height]
function fitSvg(svg) {
  const width = Math.max(svg.clientWidth, 200);
  const height = Math.max(svg.clientHeight, 60);
  svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
  return [width, height];
}

function svgMessage(svg, width, height, message) {
  svg.innerHTML = `<text x="${width / 2}" y="${height / 2}" text-anchor="middle" dominant-baseline="middle" fill="currentColor" font-size="13">${message}</text>`;
}

// Tooltip for a lap's bar
function lapTitle(lap) {
  const used = lap.wh?.toFixed(1) ?? "—";
  const allowed = lap.whAllowed?.toFixed(1) ?? "—";
  const peak = lap.peakCurrent?.toFixed(0) ?? "—";
  const partial = lap.complete ? "" : " (partial)";
  return `Lap ${lap.number}: ${used} Wh used, ${allowed} Wh allowed, ${formatClock(lap.seconds)}, peak ${peak} A${partial}`;
}

function lapBarClass(lap) {
  if (!lap.complete) return "fill-slate-400 dark:fill-slate-600";
  const overBudget = lap.wh != null && lap.whAllowed != null && lap.wh > lap.whAllowed;
  return overBudget ? "fill-red-500" : "fill-emerald-500";
}

const PEAK_CURRENT_CLASSES = { green: "fill-emerald-500", amber: "fill-amber-500", red: "fill-red-500" };

// Energy used and allowed and peak current for every lap. The selected lap is shaded, and each
// lap's column is a click target
function drawAllLapsChart(carId) {
  const svg = document.getElementById(carId + "allLapsChart");
  if (!svg || !svg.clientWidth) return;
  const car = lapCar(carId);
  const laps = car.laps;
  const [width, height] = fitSvg(svg);
  if (!laps.length) {
    svgMessage(svg, width, height, noLapsMessage(car));
    return;
  }

  const left = 36;
  const right = 36;
  const top = 10;
  const bottom = 22;
  const plotW = width - left - right;
  const plotH = height - top - bottom;
  const maxWh = Math.max(1, ...laps.map((lap) => Math.max(lap.wh ?? 0, lap.whAllowed ?? 0))) * 1.15;
  const maxA = Math.max(50, ...laps.map((lap) => lap.peakCurrent ?? 0));
  const slot = plotW / Math.max(laps.length, 10);
  const barW = Math.min(slot * 0.6, 48);
  // Rounded bars and thick lines and dots, thinning out when there are many laps
  const barRadius = Math.min(4, barW / 4);
  const lineWidth = clamp(slot * 0.06, 2, 3.5);
  const dotRadius = clamp(slot * 0.1, 3, 6);
  const labelEvery = Math.ceil(22 / slot); // Lap numbers at least 22 px apart
  const yWh = (wh) => top + plotH - wh / maxWh * plotH;
  const yA = (amps) => top + plotH - amps / maxA * plotH;

  let out = "";
  for (const fraction of [0, 0.25, 0.5, 0.75, 1]) {
    const y = top + plotH - fraction * plotH;
    out += `<line x1="${left}" x2="${width - right}" y1="${y}" y2="${y}" stroke="var(--chart-grid)" />`;
    out += `<text x="${left - 5}" y="${y}" text-anchor="end" dominant-baseline="middle" fill="currentColor" font-size="10">${Math.round(maxWh * fraction)}</text>`;
    out += `<text x="${width - right + 5}" y="${y}" dominant-baseline="middle" fill="currentColor" font-size="10">${Math.round(maxA * fraction)}</text>`;
  }
  out += `<text x="10" y="${top + plotH / 2}" fill="currentColor" font-size="10" transform="rotate(-90 10 ${top + plotH / 2})" text-anchor="middle">Wh</text>`;
  out += `<text x="${width - 6}" y="${top + plotH / 2}" fill="currentColor" font-size="10" text-anchor="middle">A</text>`;

  const peaks = [];
  laps.forEach((lap, index) => {
    const cx = left + slot * (index + 0.5);
    const selected = lap.number === car.selected;

    out += `<g data-lap="${lap.number}" class="cursor-pointer"><title>${lapTitle(lap)}</title>`;
    // The whole column is clickable, and the selected lap's column is shaded in the car's color
    out += `<rect x="${cx - slot / 2}" y="${top}" width="${slot}" height="${plotH}" fill="${selected ? "var(--car)" : "transparent"}" fill-opacity="${selected ? 0.15 : 0}" rx="3" />`;
    if (lap.wh != null) {
      const y = yWh(Math.max(0, lap.wh));
      const ring = selected ? `stroke="var(--car)" stroke-width="2"` : "";
      out += `<rect x="${cx - barW / 2}" y="${y}" width="${barW}" height="${top + plotH - y}" rx="${barRadius}" class="${lapBarClass(lap)}" ${ring} />`;
    }
    if (lap.whAllowed != null) {
      const y = yWh(lap.whAllowed);
      out += `<line x1="${cx - slot * 0.42}" x2="${cx + slot * 0.42}" y1="${y}" y2="${y}" stroke-width="${lineWidth}" class="stroke-slate-900 dark:stroke-white" />`;
    }
    out += `</g>`;
    if (selected || index % labelEvery === 0) {
      const weight = selected ? `font-weight="700" fill="var(--car)"` : `fill="currentColor"`;
      out += `<text x="${cx}" y="${height - 6}" text-anchor="middle" font-size="10" ${weight}>${lap.number}</text>`;
    }
    if (lap.peakCurrent != null) peaks.push([cx, yA(lap.peakCurrent), lap.peakCurrent]);
  });

  if (peaks.length > 1) {
    out += `<polyline points="${peaks.map(([x, y]) => `${x},${y}`).join(" ")}" fill="none" stroke-width="${lineWidth * 0.75}" stroke-linejoin="round" class="pointer-events-none stroke-amber-500" />`;
  }
  for (const [x, y, amps] of peaks) {
    const fill = PEAK_CURRENT_CLASSES[levelTone(amps, PEAK_CURRENT_OK, PEAK_CURRENT_HIGH)];
    out += `<circle cx="${x}" cy="${y}" r="${dotRadius}" stroke-width="${lineWidth * 0.75}" class="pointer-events-none ${fill} stroke-white dark:stroke-slate-900" />`;
  }

  svg.innerHTML = out;
}


//// Selected lap map ////
const LAP_HOVER_RADIUS = 16; // px, how close the pointer has to be to a map point to show it

function drawLapMap(carId) {
  const canvas = document.getElementById(carId + "lapMap");
  if (!canvas || !canvas.clientWidth) return;
  const car = lapCar(carId);
  const lap = findLap(car, car.selected);

  const ratio = window.devicePixelRatio || 1;
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  const pixelWidth = Math.round(width * ratio);
  const pixelHeight = Math.round(height * ratio);
  if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
    canvas.width = pixelWidth;
    canvas.height = pixelHeight;
  }
  const ctx = canvas.getContext("2d");
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.clearRect(0, 0, width, height);

  const points = lapMapPoints(lap);
  const outline = car.outline.points;
  const all = outline.concat(points);
  if (!all.length) {
    car.mapView = null;
    ctx.fillStyle = cssVar("--chart-text");
    ctx.font = "13px system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.fillText(lap ? "No GPS fix during this lap" : "No lap selected", width / 2, height / 2);
    showLapMapTip(carId, null);
    return;
  }

  car.mapView = fitMapView(all, width, height);
  const { toCanvas } = car.mapView;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  if (outline.length > 1) {
    ctx.strokeStyle = cssVar("--chart-track");
    ctx.lineWidth = 8;
    ctx.beginPath();
    outline.forEach(([x, y, , , time], index) => {
      const [cx, cy] = toCanvas(x, y);
      const gap = index > 0 && time - outline[index - 1][4] > car.outline.gap;
      if (index === 0 || gap) ctx.moveTo(cx, cy);
      else ctx.lineTo(cx, cy);
    });
    ctx.stroke();
  }

  ctx.lineWidth = 4;
  for (let index = 1; index < points.length; index++) {
    // Don't draw across gaps in the data
    if (points[index][4] - points[index - 1][4] > LAP_CHART_GAP) continue;
    const [x1, y1] = toCanvas(points[index - 1][0], points[index - 1][1]);
    const [x2, y2] = toCanvas(points[index][0], points[index][1]);
    ctx.strokeStyle = currentColor(points[index][2]);
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
  }

  // Where the lap starts
  if (points.length) {
    const [sx, sy] = toCanvas(points[0][0], points[0][1]);
    ctx.fillStyle = "white";
    ctx.strokeStyle = "#0f172a";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(sx, sy, 6, 0, 2 * Math.PI);
    ctx.fill();
    ctx.stroke();
  }

  // The hovered point, or the last point with a fix before it
  const hovered = car.hover != null ? points.findLast((point) => point[5] <= car.hover) : null;
  if (hovered) {
    const [cx, cy] = toCanvas(hovered[0], hovered[1]);
    ctx.fillStyle = currentColor(hovered[2]);
    ctx.strokeStyle = cssVar("--chart-text");
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(cx, cy, 7, 0, 2 * Math.PI);
    ctx.fill();
    ctx.stroke();
  }
  showLapMapTip(carId, hovered ? [hovered, toCanvas(hovered[0], hovered[1])] : null);
}

// Place the map tooltip above the hovered point. hover is [map point, [canvas x, canvas y]] or null
function showLapMapTip(carId, hover) {
  const tip = document.getElementById(carId + "lapMapTip");
  if (!tip) return;
  tip.hidden = hover == null;
  if (!hover) return;
  const [point, [cx, cy]] = hover;
  tip.innerHTML = mapTipHtml(point);
  const view = lapCar(carId).mapView;
  const gap = 12;
  const left = clamp(cx - tip.offsetWidth / 2, 4, view.width - tip.offsetWidth - 4);
  const topAbove = cy - tip.offsetHeight - gap;
  tip.style.left = left + "px";
  tip.style.top = (topAbove >= 0 ? topAbove : cy + gap) + "px";
}

function setupLapMapHover(carId) {
  const canvas = document.getElementById(carId + "lapMap");
  if (!canvas) return;
  const car = lapCar(carId);

  const hover = (event) => {
    if (!car.mapView) return;
    const rect = canvas.getBoundingClientRect();
    const px = event.clientX - rect.left;
    const py = event.clientY - rect.top;
    let nearest = null;
    let best = LAP_HOVER_RADIUS;
    for (const point of lapMapPoints(findLap(car, car.selected))) {
      const [cx, cy] = car.mapView.toCanvas(point[0], point[1]);
      const distance = Math.hypot(cx - px, cy - py);
      if (distance <= best) {
        best = distance;
        nearest = point;
      }
    }
    setLapHover(carId, nearest ? nearest[5] : null);
  };
  canvas.addEventListener("pointermove", hover);
  canvas.addEventListener("pointerdown", hover);
  canvas.addEventListener("pointerleave", (event) => {
    // A touch pointer leaves as soon as the finger lifts, so its point stays until the next tap
    if (event.pointerType !== "touch") setLapHover(carId, null);
  });
}


//// Speed, current, and pedal charts ////
// Both charts share the same sides, so the distance axis and the hover line line up
const TRACE_LEFT = 40;
const TRACE_RIGHT = 40;

// Seconds into the lap for each point
function lapSeconds(lap) {
  return lap.points.timestamp.map((time) => time - lap.startTs);
}

// Miles into the lap for each point, from the car's total distance. A point missing its distance keeps
// the one before it, and a drop is the total starting over (the car restarted), like total_change in database.py
function lapMiles(lap) {
  let miles = 0;
  let previous = null;
  return lap.points.distance.map((total) => {
    if (Number.isFinite(total)) {
      if (previous != null) miles += Math.max(0, total - previous);
      previous = total;
    }
    return miles;
  });
}

function hasDistance(lap) {
  return lap.points.distance.some(Number.isFinite);
}

// A round step for about `count` ticks across `span`
function niceStep(span, count) {
  const raw = span / count;
  const power = 10 ** Math.floor(Math.log10(raw));
  for (const multiple of [1, 2, 5, 10]) {
    if (raw <= multiple * power) return multiple * power;
  }
  return 10 * power;
}

// SVG path through the values by distance, broken where a value is missing or the time jumps (missing data)
function tracePath(times, miles, values, x, y) {
  let path = "";
  let drawing = false;
  values.forEach((value, index) => {
    if (!Number.isFinite(value)) {
      drawing = false;
      return;
    }
    const gap = index > 0 && times[index] - times[index - 1] > LAP_CHART_GAP;
    path += `${drawing && !gap ? "L" : "M"}${x(miles[index]).toFixed(1)} ${y(value).toFixed(1)}`;
    drawing = true;
  });
  return path;
}

// Area under a path for the pedal chart: each run of points closes down to the bottom of the plot
function areaPath(times, miles, values, x, y, bottomY) {
  let path = "";
  let run = [];
  const close = () => {
    if (run.length > 1) {
      path += `M${run[0][0]} ${bottomY}` + run.map(([px, py]) => `L${px} ${py}`).join("") + `L${run.at(-1)[0]} ${bottomY}Z`;
    }
    run = [];
  };
  values.forEach((value, index) => {
    const gap = index > 0 && times[index] - times[index - 1] > LAP_CHART_GAP;
    if (!Number.isFinite(value) || gap) close();
    if (Number.isFinite(value)) run.push([x(miles[index]).toFixed(1), y(value).toFixed(1)]);
  });
  close();
  return path;
}

// Distance scale for the selected lap (and the compared lap, if it's longer)
function traceScale(car, lap, width) {
  const compare = car.compare ? bestLap(car) : null;
  let length = lapMiles(lap).at(-1);
  if (compare?.points) length = Math.max(length, lapMiles(compare).at(-1));
  length = Math.max(length, 0.01);
  const plotW = width - TRACE_LEFT - TRACE_RIGHT;
  return {
    length,
    x: (miles) => TRACE_LEFT + clamp(miles / length, 0, 1) * plotW,
    toMiles: (px) => (px - TRACE_LEFT) / plotW * length,
  };
}

function distanceAxis(scale, height, bottom) {
  let out = "";
  const step = niceStep(scale.length, 8);
  const decimals = Math.max(0, -Math.floor(Math.log10(step)));
  for (let tick = 0; tick * step <= scale.length; tick++) {
    const x = scale.x(tick * step);
    out += `<line x1="${x}" x2="${x}" y1="${height - bottom}" y2="${height - bottom + 4}" stroke="var(--chart-grid)" />`;
    out += `<text x="${x}" y="${height - 5}" text-anchor="middle" fill="currentColor" font-size="10">${(tick * step).toFixed(decimals)} mi</text>`;
  }
  return out;
}

function drawTraceChart(carId) {
  const svg = document.getElementById(carId + "traceChart");
  if (!svg || !svg.clientWidth) return;
  const car = lapCar(carId);
  const lap = findLap(car, car.selected);
  const [width, height] = fitSvg(svg);
  car.trace = null;
  if (!lap?.points) {
    svgMessage(svg, width, height, lap ? "No data saved for this lap" : noLapsMessage(car));
    return;
  }
  if (!hasDistance(lap)) {
    svgMessage(svg, width, height, "No distance saved for this lap");
    return;
  }

  const top = 10;
  const bottom = 22;
  const plotH = height - top - bottom;
  const times = lapSeconds(lap);
  const miles = lapMiles(lap);
  const { speed, current } = lap.points;
  const compare = car.compare ? bestLap(car) : null;
  const compareSpeeds = compare?.points?.speed ?? [];

  const scale = traceScale(car, lap, width);
  const speedMax = Math.ceil(Math.max(10, ...speed.filter(Number.isFinite), ...compareSpeeds.filter(Number.isFinite)) / 5) * 5;
  const currentMin = Math.floor(Math.min(0, ...current.filter(Number.isFinite)) / 10) * 10;
  const currentMax = Math.ceil(Math.max(PEAK_CURRENT_HIGH, ...current.filter(Number.isFinite)) / 10) * 10;
  const ySpeed = (mph) => top + plotH - mph / speedMax * plotH;
  const yCurrent = (amps) => top + plotH - (amps - currentMin) / (currentMax - currentMin) * plotH;

  let out = "";
  for (const fraction of [0, 0.25, 0.5, 0.75, 1]) {
    const y = top + plotH - fraction * plotH;
    out += `<line x1="${TRACE_LEFT}" x2="${width - TRACE_RIGHT}" y1="${y}" y2="${y}" stroke="var(--chart-grid)" />`;
    out += `<text x="${TRACE_LEFT - 5}" y="${y}" text-anchor="end" dominant-baseline="middle" fill="currentColor" font-size="10">${Math.round(speedMax * fraction)}</text>`;
    out += `<text x="${width - TRACE_RIGHT + 5}" y="${y}" dominant-baseline="middle" fill="currentColor" font-size="10">${Math.round(currentMin + (currentMax - currentMin) * fraction)}</text>`;
  }
  if (currentMin < 0) {
    const y = yCurrent(0);
    out += `<line x1="${TRACE_LEFT}" x2="${width - TRACE_RIGHT}" y1="${y}" y2="${y}" stroke-dasharray="3 3" class="stroke-yellow-600/60" />`;
  }
  out += `<text x="10" y="${top + plotH / 2}" fill="currentColor" font-size="10" transform="rotate(-90 10 ${top + plotH / 2})" text-anchor="middle">mph</text>`;
  out += `<text x="${width - 6}" y="${top + plotH / 2}" fill="currentColor" font-size="10" text-anchor="middle">A</text>`;
  out += distanceAxis(scale, height, bottom);

  if (compare?.points && compare !== lap) {
    out += `<path d="${tracePath(lapSeconds(compare), lapMiles(compare), compareSpeeds, scale.x, ySpeed)}" fill="none" stroke-width="1.5" stroke-dasharray="5 4" class="stroke-slate-400 dark:stroke-slate-500" />`;
  }
  out += `<path d="${tracePath(times, miles, current, scale.x, yCurrent)}" fill="none" stroke-width="1.5" stroke-linejoin="round" class="stroke-yellow-600" />`;
  out += `<path d="${tracePath(times, miles, speed, scale.x, ySpeed)}" fill="none" stroke-width="2" stroke-linejoin="round" stroke="var(--car)" />`;
  out += `<g id="${carId}traceHover" class="pointer-events-none"></g>`;
  svg.innerHTML = out;

  car.trace = { scale, times, miles, ySpeed, yCurrent, top, bottom: height - bottom };
}

function drawPedalChart(carId) {
  const svg = document.getElementById(carId + "pedalChart");
  if (!svg || !svg.clientWidth) return;
  const car = lapCar(carId);
  const lap = findLap(car, car.selected);
  const [width, height] = fitSvg(svg);
  if (!lap?.points || !hasDistance(lap)) {
    svg.innerHTML = "";
    return;
  }

  const top = 6;
  const bottom = 20;
  const plotH = height - top - bottom;
  const times = lapSeconds(lap);
  const miles = lapMiles(lap);
  const scale = traceScale(car, lap, width);
  const y = (percent) => top + plotH - clamp(percent, 0, 100) / 100 * plotH;
  const throttle = lap.points.throttle.map((value) => toNum(value) / PEDAL_SCALE);
  const brake = lap.points.brake.map((value) => toNum(value) / PEDAL_SCALE);

  let out = "";
  for (const percent of [0, 50, 100]) {
    out += `<line x1="${TRACE_LEFT}" x2="${width - TRACE_RIGHT}" y1="${y(percent)}" y2="${y(percent)}" stroke="var(--chart-grid)" />`;
    out += `<text x="${TRACE_LEFT - 5}" y="${y(percent)}" text-anchor="end" dominant-baseline="middle" fill="currentColor" font-size="10">${percent}</text>`;
  }
  out += distanceAxis(scale, height, bottom);
  out += `<path d="${areaPath(times, miles, throttle, scale.x, y, y(0))}" stroke-width="1" class="fill-emerald-500/30 stroke-emerald-500" />`;
  out += `<path d="${areaPath(times, miles, brake, scale.x, y, y(0))}" stroke-width="1" class="fill-red-500/40 stroke-red-500" />`;
  out += `<g id="${carId}pedalHover" class="pointer-events-none"></g>`;
  svg.innerHTML = out;
}


//// Hover ////
function setLapHover(carId, index) {
  const car = lapCar(carId);
  if (car.hover === index) return;
  car.hover = index;
  drawLapHover(carId);
  drawLapMap(carId);
}

// Index of the point nearest a distance (miles into the lap). miles is in order
function nearestIndex(miles, target) {
  let low = 0;
  let high = miles.length - 1;
  while (low < high) {
    const mid = (low + high) >> 1; // Halfway, rounded down
    if (miles[mid] < target) low = mid + 1;
    else high = mid;
  }
  if (low > 0 && Math.abs(miles[low - 1] - target) < Math.abs(miles[low] - target)) return low - 1;
  return low;
}

// The line across both charts and the tooltip for the hovered point
function drawLapHover(carId) {
  const car = lapCar(carId);
  const lap = findLap(car, car.selected);
  const traceGroup = document.getElementById(carId + "traceHover");
  const pedalGroup = document.getElementById(carId + "pedalHover");
  const tip = document.getElementById(carId + "traceTip");
  const index = car.hover;
  const show = index != null && lap?.points && car.trace && index < car.trace.times.length;
  if (traceGroup) traceGroup.innerHTML = "";
  if (pedalGroup) pedalGroup.innerHTML = "";
  if (tip) tip.hidden = !show;
  if (!show) return;

  const { scale, times, miles, ySpeed, yCurrent, top, bottom } = car.trace;
  const x = scale.x(miles[index]);
  const speed = toNum(lap.points.speed[index]);
  const current = toNum(lap.points.current[index]);
  const voltage = toNum(lap.points.voltage[index]);
  const throttle = toNum(lap.points.throttle[index]) / PEDAL_SCALE;
  const brake = toNum(lap.points.brake[index]) / PEDAL_SCALE;

  let out = `<line x1="${x}" x2="${x}" y1="${top}" y2="${bottom}" stroke-width="1" class="stroke-slate-900/50 dark:stroke-white/60" />`;
  if (Number.isFinite(current)) out += `<circle cx="${x}" cy="${yCurrent(current)}" r="4" stroke-width="2" class="fill-yellow-600 stroke-white dark:stroke-slate-900" />`;
  if (Number.isFinite(speed)) out += `<circle cx="${x}" cy="${ySpeed(speed)}" r="4" stroke-width="2" fill="var(--car)" class="stroke-white dark:stroke-slate-900" />`;
  if (traceGroup) traceGroup.innerHTML = out;

  const pedalSvg = document.getElementById(carId + "pedalChart");
  if (pedalGroup && pedalSvg) {
    const pedalBottom = pedalSvg.clientHeight - 20;
    pedalGroup.innerHTML = `<line x1="${x}" x2="${x}" y1="6" y2="${pedalBottom}" stroke-width="1" class="stroke-slate-900/50 dark:stroke-white/60" />`;
  }

  if (!tip) return;
  const power = voltage * current;
  tip.innerHTML = `<div class="font-semibold">${formatLapTime(times[index])} <span class="font-normal text-muted">${miles[index].toFixed(3)} mi</span></div>` +
    `<div><span style="color: var(--car)">●</span> <b>${fixed(speed, 1)}</b><span class="unit">mph</span></div>` +
    `<div><span class="text-yellow-600">●</span> <b>${fixed(current, 1)}</b><span class="unit">A</span> <b>${fixed(power, 0)}</b><span class="unit">W</span></div>` +
    `<div class="text-muted">Throttle <b class="text-good">${fixed(throttle, 0)}%</b> Brake <b class="text-bad">${fixed(brake, 0)}%</b></div>`;
  const chartWidth = document.getElementById(carId + "traceChart").clientWidth;
  // Beside the line, on whichever side has room
  const left = x + 12 + tip.offsetWidth < chartWidth ? x + 12 : x - 12 - tip.offsetWidth;
  tip.style.left = Math.max(0, left) + "px";
  tip.style.top = top + "px";
}

function setupChartHover(carId) {
  const car = lapCar(carId);
  for (const id of ["traceChart", "pedalChart"]) {
    const svg = document.getElementById(carId + id);
    if (!svg) continue;
    const hover = (event) => {
      if (!car.trace) return;
      const rect = svg.getBoundingClientRect();
      const miles = car.trace.scale.toMiles(event.clientX - rect.left);
      const inside = miles >= 0 && miles <= car.trace.scale.length;
      setLapHover(carId, inside ? nearestIndex(car.trace.miles, miles) : null);
    };
    svg.addEventListener("pointermove", hover);
    svg.addEventListener("pointerdown", hover);
    svg.addEventListener("pointerleave", (event) => {
      if (event.pointerType !== "touch") setLapHover(carId, null);
    });
  }
}


//// Page setup ////
function drawLapCharts() {
  for (const carId of CAR_IDS) {
    drawAllLapsChart(carId);
    drawLapMap(carId);
    drawTraceChart(carId);
    drawPedalChart(carId);
    drawLapHover(carId);
  }
}

let lastRaceStatus = null;

// Load the laps again when a race starts or stops, or a car's lap count changes
pageHooks.timing = (data) => {
  const startedAt = data.raceStartedAt ?? null;
  const newRace = startedAt !== race.startedAt;
  const statusChanged = data.status !== lastRaceStatus;
  race.startedAt = startedAt;
  lastRaceStatus = data.status;

  for (const carId of CAR_IDS) {
    const car = lapCar(carId);
    const count = data.cars?.[carId]?.laps ?? null;
    if (newRace) {
      car.follow = true;
      car.cache.clear();
    }
    if (newRace || statusChanged || count !== car.lapCount) {
      car.lapCount = count;
      loadLaps(carId);
    }
  }
};
pageHooks.theme = drawLapCharts;

document.addEventListener("DOMContentLoaded", () => {
  buildCurrentLegends();

  for (const carId of CAR_IDS) {
    setupLapMapHover(carId);
    setupChartHover(carId);
    loadLaps(carId);

    const chart = document.getElementById(carId + "allLapsChart");
    chart?.addEventListener("click", (event) => {
      const column = event.target.closest("[data-lap]");
      if (column) selectLap(carId, Number(column.dataset.lap));
    });
    chart?.addEventListener("keydown", (event) => {
      const step = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
      if (!step) return;
      event.preventDefault();
      stepLap(carId, step);
    });

    const table = document.getElementById(carId + "lapTable");
    table?.addEventListener("click", (event) => {
      const row = event.target.closest("[data-lap]");
      if (row) selectLap(carId, Number(row.dataset.lap));
    });
    table?.closest("table").querySelectorAll("[data-sort]").forEach((button) => {
      button.addEventListener("click", () => sortLapTable(carId, button.dataset.sort));
    });
  }

  document.querySelectorAll("[data-lap-step]").forEach((button) => {
    button.addEventListener("click", () => stepLap(button.dataset.car, Number(button.dataset.lapStep)));
  });
  document.querySelectorAll("[data-compare]").forEach((checkbox) => {
    checkbox.addEventListener("change", () => {
      const carId = checkbox.dataset.compare;
      lapCar(carId).compare = checkbox.checked;
      renderSelectedLap(carId);
    });
  });

  window.addEventListener("resize", drawLapCharts);
  // The lap in progress keeps growing, and late packets can fill laps in even after the race stops,
  // so keep reloading (only changed laps are downloaded)
  setInterval(() => {
    if (race.startedAt != null) CAR_IDS.forEach(loadLaps);
  }, LAPS_REFRESH_SECONDS * 1000);
});
