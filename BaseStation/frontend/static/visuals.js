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

  updateAccelPlot(carId, toNum(data.accelX), toNum(data.accelY));
}

const ACCEL_PLOT_RADIUS = 46; // Matches the outer circle in dashboard.html

// Move the dot to the car's acceleration seen from above, with forward at the top.
// Anything past ACCEL_MAX stays on the edge of the plot
function updateAccelPlot(carId, forward, left) {
  const dot = document.getElementById(carId + "accelDot");
  if (!dot) return;
  const size = Math.hypot(forward, left);
  if (!Number.isFinite(size)) {
    dot.setAttribute("visibility", "hidden");
    return;
  }
  const scale = ACCEL_PLOT_RADIUS / Math.max(size, ACCEL_MAX);
  dot.setAttribute("cx", -left * scale);
  dot.setAttribute("cy", -forward * scale);
  dot.setAttribute("visibility", "visible");
}

// Add a packet to the acceleration graph's history. Late packets fill in where they belong
function addAccelPoint(carId, data, late = false) {
  const car = carState(carId);
  const timestamp = toNum(data.timestamp);
  if (!Number.isFinite(timestamp)) return;

  // A live packet is the newest, so anything after it is from before the car's clock was corrected
  if (!late) car.accel = car.accel.filter((point) => point[0] < timestamp);
  let index = car.accel.length;
  while (index > 0 && car.accel[index - 1][0] > timestamp) index--;
  if (index > 0 && car.accel[index - 1][0] === timestamp) return;
  car.accel.splice(index, 0, [timestamp, toNum(data.accelX), toNum(data.accelY), toNum(data.accelZ)]);
  trimAccelPoints(car);
}

// Add the points the page missed (from the server's /api/accel) to the ones it already has
function mergeAccelPoints(carId, points) {
  const car = carState(carId);
  const have = new Set(car.accel.map((point) => point[0]));
  const missed = points.filter((point) => !have.has(point[0]));
  car.accel = car.accel.concat(missed).sort((a, b) => a[0] - b[0]);
  trimAccelPoints(car);
}

function trimAccelPoints(car) {
  const since = car.accel.at(-1)?.[0] - ACCEL_SECONDS;
  while (car.accel[0]?.[0] < since) car.accel.shift();
}

// SVG path of one value in the history, broken where the value or packets are missing
function accelPath(points, valueIndex, x, y) {
  let path = "";
  let previous = null; // Timestamp of the last point drawn, or null to start a new line
  for (const point of points) {
    const value = point[valueIndex];
    if (!Number.isFinite(value)) {
      previous = null;
      continue;
    }
    const connected = previous != null && point[0] - previous <= LAP_CHART_GAP;
    path += `${connected ? "L" : "M"}${x(point[0]).toFixed(1)} ${y(value).toFixed(1)}`;
    previous = point[0];
  }
  return path;
}

function drawAccelChart(carId) {
  const svg = document.getElementById(carId + "accelChart");
  if (!svg || !svg.clientWidth) return;
  const points = carState(carId).accel;
  const width = svg.clientWidth;
  const height = svg.clientHeight;
  svg.setAttribute("viewBox", `0 0 ${width} ${height}`);

  const left = 26;
  const right = 6;
  const top = 8;
  const bottom = 20;
  const values = points.flatMap((point) => point.slice(1)).filter(Number.isFinite);
  // Always fits gravity and normal driving, and grows in steps of 5 for anything bigger
  const min = Math.floor(Math.min(-5, ...values) / 5) * 5;
  const max = Math.ceil(Math.max(15, ...values) / 5) * 5;
  const newest = points.at(-1)?.[0] ?? 0;
  const x = (timestamp) => width - right - (newest - timestamp) / ACCEL_SECONDS * (width - left - right);
  const y = (value) => top + (max - value) / (max - min) * (height - top - bottom);

  let out = "";
  const step = max - min > 30 ? 10 : 5;
  for (let value = Math.ceil(min / step) * step; value <= max; value += step) {
    const zero = value === 0 ? `class="stroke-slate-400 dark:stroke-slate-500"` : `stroke="var(--chart-grid)"`;
    out += `<line x1="${left}" x2="${width - right}" y1="${y(value)}" y2="${y(value)}" ${zero} />`;
    out += `<text x="${left - 5}" y="${y(value)}" text-anchor="end" dominant-baseline="middle" fill="currentColor" font-size="10">${value}</text>`;
  }
  for (const [ago, anchor] of [[ACCEL_SECONDS, "start"], [ACCEL_SECONDS / 2, "middle"], [0, "end"]]) {
    out += `<text x="${x(newest - ago)}" y="${height - 5}" text-anchor="${anchor}" fill="currentColor" font-size="10">${ago ? `-${formatClock(ago)}` : "latest"}</text>`;
  }

  const line = (valueIndex, color) =>
    `<path d="${accelPath(points, valueIndex, x, y)}" fill="none" stroke-width="1.5" stroke-linejoin="round" ${color} />`;
  out += line(3, `class="stroke-emerald-500"`);
  out += line(2, `class="stroke-amber-500"`);
  out += line(1, `stroke="var(--car)"`);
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

// Add GPS points the page missed (from the server's /api/track). Points already on the page
// are kept, so the map tooltip can keep its point. Points are [x, y, current, speed, timestamp]
function mergeMapPoints(carId, points) {
  const car = carState(carId);
  const byTime = new Map(car.points.map((point) => [point[4], point]));
  for (const point of points) {
    if (!byTime.has(point[4])) byTime.set(point[4], point);
  }
  car.points = [...byTime.values()].sort((a, b) => a[4] - b[4]).slice(-MAP_POINTS);
}

// Add one point where it belongs in time (late packets fill in earlier times), unless it's already there
function addMapPoint(car, point) {
  const points = car.points;
  let index = points.length;
  while (index > 0 && points[index - 1][4] > point[4]) index--;
  if (index > 0 && points[index - 1][4] === point[4]) return;
  points.splice(index, 0, point);
  if (points.length > MAP_POINTS) points.shift();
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

// Add a packet's GPS position to the map (late packets too, where they belong)
function addPacketPoint(carId, data) {
  // Map points match the server's (add_map_point in telemetry.py): missing current is 0 A,
  // and a point needs a GPS fix and a timestamp
  const x = toNum(data.gpsX);
  const y = toNum(data.gpsY);
  const timestamp = toNum(data.timestamp);
  if (data.fix !== true || !Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(timestamp)) return;
  const current = toNum(data.current);
  const speed = toNum(data.speed);
  addMapPoint(carState(carId), [x, y, Number.isFinite(current) ? current : 0, Number.isFinite(speed) ? speed : null, timestamp]);
}

// The lap in progress during a race, otherwise the recent trail
function mapPoints(car) {
  if (raceActive() && car.lapStartTs != null) {
    const lap = pointsSince(car.points, car.lapStartTs);
    if (lap.length) return lap;
  }
  return car.points.slice(-TRAIL_POINTS);
}

// The track outline drawn under the colored points. During a race it only covers the race
function mapOutline(car) {
  return raceActive() && car.startTs != null ? pointsSince(car.points, car.startTs) : car.points;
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

  const points = mapPoints(car);
  const outline = mapOutline(car);
  const all = outline.concat(points);
  if (!all.length) {
    ctx.fillStyle = cssVar("--chart-text");
    ctx.font = "13px system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.fillText("Waiting for a GPS fix", width / 2, height / 2);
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
  if (car.autoLap.enabled && !car.autoLap.line && !autoLapSaveFailed) {
    car.autoLap.line = defaultAutoLapLine(car.mapView);
    if (autoLapSync) syncAutoLapLines(carId);
    saveAutoLap({ cars: { [carId]: { enabled: true, line: car.autoLap.line } } });
  }

  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  if (outline.length > 1) {
    ctx.strokeStyle = cssVar("--chart-track");
    ctx.lineWidth = 8;
    ctx.beginPath();
    outline.forEach(([x, y], index) => {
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

  // Show where both cars are, with this car on top
  const carIds = Object.keys(cars).filter((id) => id !== carId).concat(carId);
  for (const id of carIds) {
    const position = carState(id).points.at(-1);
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
    saveAutoLap({ cars: { [carId]: { line: car.autoLap.line } } });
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
  document.querySelectorAll(`[data-auto-lap="${carId}"]`).forEach((toggle) => { toggle.checked = enabled; });
  document.querySelectorAll(`[data-lap-button="${carId}"]`).forEach((button) => { button.disabled = enabled; });
  const lapControls = document.getElementById(carId + "lapControls");
  if (lapControls) lapControls.title = enabled ? "Turn off automatic lapping to use the lap buttons" : "";
  // The sync checkbox only shows next to a map whose line is showing
  const syncRow = document.getElementById(carId + "autoLapSyncRow");
  if (syncRow) syncRow.hidden = !enabled;
  drawMap(carId);
}

// Show line syncing as on or off
function setAutoLapSync(sync) {
  autoLapSync = sync;
  document.querySelectorAll("[data-auto-lap-sync]").forEach((checkbox) => { checkbox.checked = sync; });
  drawAllMaps();
}

function flashLapButton(carId) {
  const button = document.getElementById(carId + "lapPlus");
  if (!button) return;
  button.classList.remove("lap-flash");
  void button.offsetWidth; // Reading the layout restarts the animation if it's already flashing
  button.classList.add("lap-flash");
}
