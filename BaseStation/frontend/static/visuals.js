//// Gauges ////
const SPEED_START_ANGLE = 150; // Degrees, clockwise from the right, matching the arc in dashboard.html
const SPEED_SWEEP = 240; // How far to sweep the speed gauge around

function polar(radius, angle) {
  const rad = angle * Math.PI / 180;
  return [100 + radius * Math.cos(rad), 100 + radius * Math.sin(rad)];
}

function buildSpeedTicks() {
  document.querySelectorAll("[id$='speedTicks']").forEach((group) => {
    let svg = "";
    // A tick every 5 mph, longer every 10
    for (let mph = 0; mph <= SPEED_MAX; mph += 5) {
      const angle = SPEED_START_ANGLE + SPEED_SWEEP * mph / SPEED_MAX;
      const [x1, y1] = polar(91, angle);
      const [x2, y2] = polar(mph % 10 === 0 ? 99 : 95, angle);
      svg += `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke-width="3" />`;
    }
    group.innerHTML = svg;
  });
}

function updateSpeedTarget(carId, target) {
  const marker = document.getElementById(carId + "speedTarget");
  if (!marker) return;
  if (target == null) {
    marker.setAttribute("visibility", "hidden");
    return;
  }
  const angle = SPEED_START_ANGLE + SPEED_SWEEP * clamp(target / SPEED_MAX, 0, 1);
  marker.setAttribute("transform", `rotate(${angle} 100 100)`);
  marker.setAttribute("visibility", "visible");
}

function updateGauges(carId, data) {
  const speed = toNum(data.speed);
  const arc = document.getElementById(carId + "speedArc");
  // The arc's pathLength is 100, so the dash length is the percent of the arc that's filled
  if (arc) arc.setAttribute("stroke-dasharray", `${toPercent(speed / SPEED_MAX * 100)} 100`);
  setNum(carId + "pitSpeed", speed, 1);

  const throttle = toNum(data.throttle) / PEDAL_SCALE;
  const brake = toNum(data.brake) / PEDAL_SCALE;
  setHeight(carId + "throttleBar", throttle);
  setHeight(carId + "brakeBar", brake);

  const voltage = toNum(data.voltage);
  const current = toNum(data.current);
  setNum(carId + "power", voltage * current, 0);

  // The analysis found the motor still drawing current while the mechanical brake was on
  const brakeWarn = document.getElementById(carId + "brakeWarn");
  if (brakeWarn) brakeWarn.hidden = !(brake > BRAKE_ON && current > CURRENT_ON);

  TEMP_FIELDS.forEach((field) => {
    const temp = toNum(data[field]);
    const tone = levelTone(temp, WARM_TEMP, HOT_TEMP);
    setWidth(carId + field + "Bar", temp / TEMP_MAX * 100);
    setTone(document.getElementById(carId + field + "Bar"), BG_TONES, tone);
    // Only the hot temperatures are colored, so the numbers stay easy to read
    setTone(document.getElementById(carId + field), TEXT_TONES, tone === "red" ? "red" : null);
  });

  const horizon = document.getElementById(carId + "horizon");
  if (horizon) {
    const roll = toNum(data.roll);
    const pitch = toNum(data.pitch);
    const angle = Number.isFinite(roll) ? -roll : 0;
    const offset = Number.isFinite(pitch) ? clamp(pitch, -45, 45) : 0;
    horizon.setAttribute("transform", `rotate(${angle}) translate(0 ${offset})`);
  }

  const heading = toNum(data.heading);
  const rose = document.getElementById(carId + "compassRose");
  if (rose) {
    const angle = Number.isFinite(heading) ? heading : 0;
    rose.setAttribute("transform", `rotate(${-angle})`);
    // Keep the letters upright as the rose turns
    rose.querySelectorAll("text").forEach((letter) => {
      const x = letter.getAttribute("x") ?? 0;
      const y = letter.getAttribute("y") ?? 0;
      letter.setAttribute("transform", `rotate(${angle} ${x} ${y})`);
    });
  }
}


//// Lap energy chart ////
// Lap summary like "#4 · 9.8 Wh · 1:52"
function formatLapSummary(lap) {
  if (!lap) return "—";
  const energy = lap.wh != null ? lap.wh.toFixed(1) + " Wh" : "—";
  return `#${lap.number} · ${energy} · ${formatClock(lap.seconds)}`;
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

function drawLapChart(carId) {
  const svg = document.getElementById(carId + "lapChart");
  if (!svg) return;
  const car = carState(carId);
  const laps = car.laps.slice(-CHART_LAPS);

  setText(carId + "lastLapEnergy", formatLapSummary(car.laps.at(-1)));
  setText(carId + "bestLapEnergy", formatLapSummary(bestLap(car)));

  if (!laps.length) {
    svg.innerHTML = `<text x="160" y="75" text-anchor="middle" fill="currentColor" font-size="11">Lap energy appears after the first lap</text>`;
    return;
  }

  // Size of the svg viewBox, and the margins around the plot for the axis labels
  const width = 320;
  const height = 150;
  const left = 30;
  const right = 30;
  const top = 8;
  const bottom = 20;
  const plotW = width - left - right;
  const plotH = height - top - bottom;
  const maxWh = Math.max(1, ...laps.map((lap) => Math.max(lap.wh ?? 0, lap.whAllowed ?? 0))) * 1.15;
  const maxA = Math.max(50, ...laps.map((lap) => lap.peakCurrent ?? 0));
  const slot = plotW / Math.max(laps.length, 6);
  const barW = slot * 0.6;
  const yWh = (wh) => top + plotH - wh / maxWh * plotH;
  const yA = (amps) => top + plotH - amps / maxA * plotH;

  let out = "";
  for (const fraction of [0, 0.5, 1]) {
    const y = top + plotH - fraction * plotH;
    out += `<line x1="${left}" x2="${width - right}" y1="${y}" y2="${y}" stroke="var(--chart-grid)" />`;
    out += `<text x="${left - 4}" y="${y}" text-anchor="end" dominant-baseline="middle" fill="currentColor" font-size="9">${Math.round(maxWh * fraction)}</text>`;
    out += `<text x="${width - right + 4}" y="${y}" dominant-baseline="middle" fill="currentColor" font-size="9">${Math.round(maxA * fraction)}</text>`;
  }
  out += `<text x="2" y="${top + plotH / 2}" fill="currentColor" font-size="9" transform="rotate(-90 6 ${top + plotH / 2})" text-anchor="middle">Wh</text>`;
  out += `<text x="${width - 4}" y="${top + plotH / 2}" fill="currentColor" font-size="9" text-anchor="middle">A</text>`;

  const peaks = [];
  laps.forEach((lap, index) => {
    const cx = left + slot * (index + 0.5);

    out += `<g><title>${lapTitle(lap)}</title>`;
    if (lap.wh != null) {
      const y = yWh(Math.max(0, lap.wh));
      out += `<rect x="${cx - barW / 2}" y="${y}" width="${barW}" height="${top + plotH - y}" rx="2" class="${lapBarClass(lap)}" />`;
    }
    if (lap.whAllowed != null) {
      const y = yWh(lap.whAllowed);
      out += `<line x1="${cx - slot * 0.42}" x2="${cx + slot * 0.42}" y1="${y}" y2="${y}" stroke-width="2" class="stroke-slate-900 dark:stroke-white" />`;
    }
    out += `</g>`;
    out += `<text x="${cx}" y="${height - 6}" text-anchor="middle" fill="currentColor" font-size="9">${lap.number}</text>`;
    if (lap.peakCurrent != null) peaks.push([cx, yA(lap.peakCurrent), lap.peakCurrent]);
  });

  if (peaks.length > 1) {
    out += `<polyline points="${peaks.map(([x, y]) => `${x},${y}`).join(" ")}" fill="none" stroke-width="1.5" class="stroke-amber-500" />`;
  }
  for (const [x, y, amps] of peaks) {
    const fill = PEAK_CURRENT_CLASSES[levelTone(amps, PEAK_CURRENT_OK, PEAK_CURRENT_HIGH)];
    out += `<circle cx="${x}" cy="${y}" r="3.5" stroke-width="1.5" class="${fill} stroke-white dark:stroke-slate-900" />`;
  }

  svg.innerHTML = out;
}


//// Track map ////
function currentColor(amps) {
  if (amps < 0) {
    // Regen: green fading into blue
    const fraction = clamp(amps / MAP_CURRENT_MIN, 0, 1);
    return `hsl(${140 + 80 * fraction} ${70 + 10 * fraction}% ${45 + 7 * fraction}%)`;
  }
  // Green through yellow to red
  const fraction = clamp(amps / MAP_CURRENT_MAX, 0, 1);
  return `hsl(${140 - 140 * fraction} ${70 + 10 * fraction}% ${45 + 5 * Math.sin(fraction * Math.PI)}%)`;
}

// Draw the map legends from currentColor so they always match the map
function buildCurrentLegends() {
  const range = MAP_CURRENT_MAX - MAP_CURRENT_MIN;
  const stops = [];
  for (let amps = MAP_CURRENT_MIN; amps <= MAP_CURRENT_MAX; amps += 5) {
    stops.push(`${currentColor(amps)} ${(amps - MAP_CURRENT_MIN) / range * 100}%`);
  }
  document.querySelectorAll(".current-legend").forEach((bar) => {
    bar.style.background = `linear-gradient(to right, ${stops.join(", ")})`;
  });
  document.querySelectorAll(".current-legend-zero").forEach((label) => {
    label.style.left = -MAP_CURRENT_MIN / range * 100 + "%";
  });
}

// The completed lap the map is showing, or null in the live view
function mapLap(car) {
  if (car.mapMode === "last") return car.laps.at(-1) ?? null;
  if (car.mapMode === "best") return bestLap(car);
  return null;
}

function mapPoints(car) {
  if (car.mapMode !== "live") return mapLap(car)?.points ?? [];
  return raceActive() && car.lap?.points.length ? car.lap.points : car.trail;
}

// Lap number, time, and energy in the corner of the map, for the Last lap and Best lap views
function updateMapLapBadge(carId) {
  const badge = document.getElementById(carId + "mapLap");
  if (!badge) return;
  const lap = mapLap(carState(carId));
  badge.hidden = lap == null;
  if (!lap) return;
  const energy = lap.wh != null ? lap.wh.toFixed(1) : "—";
  const partial = lap.complete ? "" : ` <span class="text-muted">(partial)</span>`;
  badge.innerHTML = `<b>Lap ${lap.number}</b> · ${formatLapTime(lap.seconds)} · ${energy}<span class="unit">Wh</span>${partial}`;
}

// Fit the points in the canvas with the same scale on both axes.
// Returns converters between GPS meters and canvas pixels
function fitMapView(points, width, height) {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const [x, y] of points) {
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minY = Math.min(minY, y);
    maxY = Math.max(maxY, y);
  }
  const spanX = maxX - minX;
  const spanY = maxY - minY;

  const pad = 16; // px
  // Spans under 1 m are treated as 1 m, so a single point doesn't zoom in forever
  const scaleX = (width - 2 * pad) / Math.max(spanX, 1);
  const scaleY = (height - 2 * pad) / Math.max(spanY, 1);
  const scale = Math.min(scaleX, scaleY);
  const offsetX = (width - spanX * scale) / 2;
  const offsetY = (height - spanY * scale) / 2;
  // GPS Y points north, the canvas Y points down
  return {
    width,
    height,
    toCanvas: (x, y) => [offsetX + (x - minX) * scale, height - offsetY - (y - minY) * scale],
    toGps: (cx, cy) => [minX + (cx - offsetX) / scale, minY + (height - offsetY - cy) / scale],
  };
}

function drawMap(carId) {
  const canvas = document.getElementById(carId + "map");
  if (!canvas || !canvas.clientWidth) return;
  const car = carState(carId);

  // Draw at the screen's real pixel density so lines stay sharp
  const ratio = window.devicePixelRatio || 1; // || is like the ?? operator, but it also throws out 0
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  const pixelWidth = Math.round(width * ratio);
  const pixelHeight = Math.round(height * ratio);
  // Setting the size clears the canvas, so only do it when the size changed
  if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
    canvas.width = pixelWidth;
    canvas.height = pixelHeight;
  }
  const ctx = canvas.getContext("2d");
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.clearRect(0, 0, width, height);
  updateMapLapBadge(carId);

  const points = mapPoints(car);
  const all = car.track.concat(points);
  if (!all.length) {
    ctx.fillStyle = cssVar("--chart-text");
    ctx.font = "13px system-ui, sans-serif";
    ctx.textAlign = "center";
    const message = car.mapMode === "live" ? "Waiting for a GPS fix" : "No lap recorded yet";
    ctx.fillText(message, width / 2, height / 2);
    drawMapHover(carId, ctx, points);
    return;
  }

  // The auto lap line is part of the fit so it can't end up off the map.
  // Hold the view still while the line is dragged, so the line stays under the pointer
  const showLine = car.autoLap.enabled && car.autoLap.line;
  if (!car.mapDrag || !car.mapView) {
    const fitPoints = showLine ? all.concat(car.autoLap.line) : all;
    car.mapView = fitMapView(fitPoints, width, height);
  }
  const { toCanvas } = car.mapView;

  // A new line is placed once the map has a view to put it in
  if (car.autoLap.enabled && !car.autoLap.line) {
    car.autoLap.line = defaultAutoLapLine(car.mapView);
    car.autoLap.lineRace = currentLineRace();
    if (autoLapSync) syncAutoLapLines(carId);
  }

  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  if (car.track.length > 1) {
    ctx.strokeStyle = cssVar("--chart-track");
    ctx.lineWidth = 8;
    ctx.beginPath();
    car.track.forEach(([x, y], index) => {
      const [cx, cy] = toCanvas(x, y);
      if (index === 0) ctx.moveTo(cx, cy);
      else ctx.lineTo(cx, cy);
    });
    ctx.stroke();
  }

  ctx.lineWidth = 4;
  for (let index = 1; index < points.length; index++) {
    const [x1, y1] = toCanvas(points[index - 1][0], points[index - 1][1]);
    const [x2, y2] = toCanvas(points[index][0], points[index][1]);
    ctx.strokeStyle = currentColor(points[index][2]);
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
  }

  if (car.autoLap.enabled && car.autoLap.line) {
    const ends = car.autoLap.line.map(([x, y]) => toCanvas(x, y));
    drawAutoLapLine(ctx, ends);
  }

  if (car.mapMode === "live") {
    // Show where both cars are, with this car on top
    const carIds = Object.keys(cars).filter((id) => id !== carId).concat(carId);
    for (const id of carIds) {
      const position = carState(id).trail.at(-1);
      if (!position) continue;
      const [cx, cy] = toCanvas(position[0], position[1]);
      const isThisCar = id === carId;
      // Each car's map sits inside its accent class, which sets --car
      const carMap = document.getElementById(id + "map") ?? canvas;
      ctx.fillStyle = getComputedStyle(carMap).getPropertyValue("--car");
      ctx.strokeStyle = isThisCar ? "white" : cssVar("--chart-grid");
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.arc(cx, cy, isThisCar ? 7 : 5, 0, 2 * Math.PI);
      ctx.fill();
      ctx.stroke();
    }
  }

  drawMapHover(carId, ctx, points);
}

// Ring the hovered point and move the tooltip to it. The live trail drops old points,
// so the tooltip goes away if its point is no longer on the map
function drawMapHover(carId, ctx, points) {
  const car = carState(carId);
  const tip = document.getElementById(carId + "mapTip");
  if (!car.mapHover || !car.mapView || !points.includes(car.mapHover)) {
    car.mapHover = null;
    if (tip) tip.hidden = true;
    return;
  }

  const [cx, cy] = car.mapView.toCanvas(car.mapHover[0], car.mapHover[1]);
  ctx.fillStyle = currentColor(car.mapHover[2]);
  ctx.strokeStyle = cssVar("--chart-text");
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(cx, cy, 6, 0, 2 * Math.PI);
  ctx.fill();
  ctx.stroke();

  if (!tip) return;
  tip.hidden = false;
  // Above the point, or below it near the top. Kept inside the map sideways
  const gap = 12;
  const left = clamp(cx - tip.offsetWidth / 2, 4, car.mapView.width - tip.offsetWidth - 4);
  const topAbove = cy - tip.offsetHeight - gap;
  const top = topAbove >= 0 ? topAbove : cy + gap;
  tip.style.left = left + "px";
  tip.style.top = top + "px";
}

function drawAllMaps() {
  Object.keys(cars).forEach(drawMap);
}

function setMapMode(carId, mode) {
  const car = carState(carId);
  car.mapMode = mode;
  car.mapHover = null;
  document.querySelectorAll(`[data-car="${carId}"][data-map-mode]`).forEach((button) => {
    button.setAttribute("aria-pressed", String(button.dataset.mapMode === mode));
  });
  drawMap(carId);
}


//// Auto lap line ////
const LINE_HANDLE_RADIUS = 7; // px, the dots on the ends of the line
const LINE_HIT_SLOP = 14; // px, how close a press has to be to grab the line or a handle
const LINE_MIN_HALF = 5; // m, half the length of a new line at least, in case the map only has a few points

// A new line starts in the middle of the map, which is usually the infield, so it can't mark a lap
// until it's dragged onto the track
function defaultAutoLapLine(view) {
  const [cx, cy] = view.toGps(view.width / 2, view.height / 2);
  const half = Math.max(view.toGps(view.width * 0.65, 0)[0] - cx, LINE_MIN_HALF);
  return [[cx - half, cy], [cx + half, cy]];
}

// Drawn as a checkered line with a handle on each end. ends are canvas [x, y] points
function drawAutoLapLine(ctx, ends) {
  const [[x1, y1], [x2, y2]] = ends;
  ctx.lineCap = "butt";
  ctx.lineWidth = 6;
  ctx.strokeStyle = "white";
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(x2, y2);
  ctx.stroke();
  ctx.strokeStyle = "#0f172a";
  ctx.setLineDash([6, 6]);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.lineCap = "round";

  ctx.fillStyle = "white";
  ctx.strokeStyle = "#0f172a";
  ctx.lineWidth = 2;
  for (const [x, y] of ends) {
    ctx.beginPath();
    ctx.arc(x, y, LINE_HANDLE_RADIUS, 0, 2 * Math.PI);
    ctx.fill();
    ctx.stroke();
  }
}

function distanceToSegment([px, py], [x1, y1], [x2, y2]) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lengthSquared = dx * dx + dy * dy;

  // How far along the segment the closest point is, from 0 (the first end) to 1 (the second)
  let fraction = 0;
  if (lengthSquared > 0) {
    fraction = clamp(((px - x1) * dx + (py - y1) * dy) / lengthSquared, 0, 1);
  }

  return Math.hypot(px - (x1 + fraction * dx), py - (y1 + fraction * dy));
}

// What part of the auto lap line is at a canvas point: 0 or 1 for an end, "line" for the middle, or null
function autoLapLineHit(carId, point) {
  const car = carState(carId);
  if (!car.autoLap.enabled || !car.autoLap.line || !car.mapView) return null;
  const ends = car.autoLap.line.map(([x, y]) => car.mapView.toCanvas(x, y));
  for (const index of [0, 1]) {
    if (Math.hypot(point[0] - ends[index][0], point[1] - ends[index][1]) <= LINE_HIT_SLOP) return index;
  }
  return distanceToSegment(point, ends[0], ends[1]) <= LINE_HIT_SLOP ? "line" : null;
}

function lineHoverCursor(hit) {
  if (hit === "line") return "grab";
  if (hit != null) return "move"; // One of the ends
  return "";
}

// Drag the middle of the line to move it, or an end to resize and turn it
function setupAutoLapDragging(carId) {
  const canvas = document.getElementById(carId + "map");
  if (!canvas) return;
  const car = carState(carId);
  // Pointer position in canvas pixels, kept inside the canvas so the line can't be lost off the edge
  const canvasPoint = (event) => {
    const rect = canvas.getBoundingClientRect();
    const x = clamp(event.clientX - rect.left, 0, rect.width);
    const y = clamp(event.clientY - rect.top, 0, rect.height);
    return [x, y];
  };

  canvas.addEventListener("pointerdown", (event) => {
    const point = canvasPoint(event);
    const hit = autoLapLineHit(carId, point);
    if (hit == null) return;
    event.preventDefault();
    canvas.setPointerCapture(event.pointerId);
    car.mapDrag = {
      hit, // Which part of the line is being dragged
      start: car.mapView.toGps(...point), // Where the drag started, in GPS meters
      line: car.autoLap.line.map((end) => [...end]), // The line before the drag
    };
    canvas.style.cursor = "grabbing";
  });

  canvas.addEventListener("pointermove", (event) => {
    const point = canvasPoint(event);
    const drag = car.mapDrag;
    if (!drag) {
      canvas.style.cursor = lineHoverCursor(autoLapLineHit(carId, point));
      return;
    }
    const [x, y] = car.mapView.toGps(...point);
    if (drag.hit === "line") {
      const dx = x - drag.start[0];
      const dy = y - drag.start[1];
      car.autoLap.line = drag.line.map(([lx, ly]) => [lx + dx, ly + dy]);
    } else {
      car.autoLap.line[drag.hit] = [x, y];
    }
    car.autoLap.lineRace = currentLineRace();
    if (autoLapSync) {
      syncAutoLapLines(carId);
      drawAllMaps();
    } else {
      drawMap(carId);
    }
  });

  const endDrag = () => {
    if (!car.mapDrag) return;
    car.mapDrag = null;
    canvas.style.cursor = "";
    saveAutoLap();
    drawMap(carId);
  };
  canvas.addEventListener("pointerup", endDrag);
  canvas.addEventListener("pointercancel", endDrag);

  // On touch screens, only stop the page from scrolling when the touch grabs the line
  canvas.addEventListener("touchstart", (event) => {
    const rect = canvas.getBoundingClientRect();
    const touch = event.touches[0];
    const point = [touch.clientX - rect.left, touch.clientY - rect.top];
    if (autoLapLineHit(carId, point) != null) event.preventDefault();
  }, { passive: false });
}

//// Map tooltip ////
const MAP_HOVER_RADIUS = 16; // px, how close the pointer has to be to a point to show it

function mapTipHtml(point) {
  const [, , amps, mph] = point;
  const speed = mph != null ? mph.toFixed(1) : "—";
  const swatch = `<span class="inline-block size-2 rounded-full" style="background: ${currentColor(amps)}"></span>`;
  return `<div class="flex items-center gap-1.5">${swatch}<b>${amps.toFixed(1)}</b><span class="unit">A</span></div>` +
    `<div><b>${speed}</b><span class="unit">mph</span></div>`;
}

// Show the current and speed of the map point nearest the pointer
function setupMapHover(carId) {
  const canvas = document.getElementById(carId + "map");
  const tip = document.getElementById(carId + "mapTip");
  if (!canvas || !tip) return;
  const car = carState(carId);

  const hover = (event) => {
    const rect = canvas.getBoundingClientRect();
    const point = [event.clientX - rect.left, event.clientY - rect.top];
    let nearest = null;
    // Not while the auto lap line is dragged or under the pointer, the line's cursor shows instead
    if (car.mapView && !car.mapDrag && autoLapLineHit(carId, point) == null) {
      let best = MAP_HOVER_RADIUS;
      for (const mapPoint of mapPoints(car)) {
        const [cx, cy] = car.mapView.toCanvas(mapPoint[0], mapPoint[1]);
        const distance = Math.hypot(cx - point[0], cy - point[1]);
        if (distance <= best) {
          best = distance;
          nearest = mapPoint;
        }
      }
    }
    if (nearest === car.mapHover) return;
    car.mapHover = nearest;
    if (nearest) tip.innerHTML = mapTipHtml(nearest);
    drawMap(carId);
  };

  canvas.addEventListener("pointermove", hover);
  // Touch screens don't hover, so a tap shows the point instead
  canvas.addEventListener("pointerdown", hover);
  canvas.addEventListener("pointerleave", (event) => {
    // A touch pointer leaves as soon as the finger lifts, so its tooltip stays until the next tap
    if (event.pointerType === "touch" || !car.mapHover) return;
    car.mapHover = null;
    drawMap(carId);
  });
}


//// Auto lap controls ////
// Turn auto lapping on or off for a car. The manual lap buttons stay visible but are disabled while it's on
function setAutoLap(carId, enabled) {
  const car = carState(carId);
  car.autoLap.enabled = enabled;
  if (enabled && autoLapSync) syncAutoLapLines(carId);
  document.querySelectorAll(`[data-auto-lap="${carId}"]`).forEach((toggle) => { toggle.checked = enabled; });
  document.querySelectorAll(`[data-lap-button="${carId}"]`).forEach((button) => { button.disabled = enabled; });
  const lapControls = document.getElementById(carId + "lapControls");
  if (lapControls) lapControls.title = enabled ? "Turn off automatic lapping to use the lap buttons" : "";
  // The sync checkbox only shows next to a map whose line is showing
  const syncRow = document.getElementById(carId + "autoLapSyncRow");
  if (syncRow) syncRow.hidden = !enabled;
  drawMap(carId);
}

// Turn line syncing on or off. carId is the car whose line the others jump to
function setAutoLapSync(sync, carId) {
  autoLapSync = sync;
  document.querySelectorAll("[data-auto-lap-sync]").forEach((checkbox) => { checkbox.checked = sync; });
  if (sync && carId) syncAutoLapLines(carId);
  drawAllMaps();
}

function flashLapButton(carId) {
  const button = document.getElementById(carId + "lapPlus");
  if (!button) return;
  button.classList.remove("lap-flash");
  void button.offsetWidth; // Reading the layout restarts the animation if it's already flashing
  button.classList.add("lap-flash");
}
