# Automatic lapping: marks a lap when a car's GPS points cross its auto lap line. The line and the
# other auto lap settings are saved with the race state (state.py)

import bisect

from BaseStation.frontend.race import add_lap, change_state
from BaseStation.frontend.state import load_state, race_status
from BaseStation.frontend.telemetry import map_points, point_time

AUTO_LAP_MIN_SECONDS = 5  # Car seconds after a lap mark before the auto lap line can mark another (stops GPS jitter on the line from double counting)
AUTO_LAP_MAX_GAP = 3  # Seconds between two GPS points before the step between them is too long to trust for a line crossing

# Car timestamp of the last crossing this worker marked a lap for, per car: (race started_at, timestamp)
auto_lap_triggered = {}


def segments_cross(p1, p2, q1, q2):
    # True if segment p1-p2 crosses segment q1-q2. Points are [x, y]
    def side(a, b, c):
        # Which side of the line a-b point c is on: 1, -1, or 0 if it's on the line
        cross = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
        return (cross > 0) - (cross < 0)
    # They cross when each segment's ends are on opposite sides of the other segment. A p point exactly on q
    # counts as being on one side of it, so a path of p points that lands on q still crosses it exactly once
    return side(p1, p2, q1) * side(p1, p2, q2) < 0 and (side(q1, q2, p1) < 0) != (side(q1, q2, p2) < 0)


def check_auto_lap(car_id, point, settings):
    # Mark a lap if the GPS steps into or out of a new point cross the car's auto lap line.
    # A late packet's point lands between two older ones, so either step can be new.
    # Every worker checks, and the second lap+ for the same crossing is rejected by add_lap
    auto = settings["cars"].get(car_id)
    if not auto or not auto["enabled"] or not auto["line"]:
        return

    points = map_points[car_id]
    index = bisect.bisect_left(points, point[4], key=point_time)
    if index >= len(points) or points[index] is not point:
        return  # Too old to keep

    before = points[index - 1] if index > 0 else None
    after = points[index + 1] if index + 1 < len(points) else None
    for start, end in [(before, point), (point, after)]:
        if start is None or end is None:
            continue
        # A step across a gap in the data (a blackout that hasn't been filled in yet) cuts
        # across the track, so it can't show where the car went
        if end[4] - start[4] > AUTO_LAP_MAX_GAP:
            continue
        if not segments_cross(start, end, auto["line"][0], auto["line"][1]):
            continue

        state = load_state()
        if race_status(state) != "Running":
            return
        car_state = state["cars"][car_id]
        last_mark = car_state["laps"][-1]["car_ts"] if car_state["laps"] else car_state["start_ts"]
        triggered = auto_lap_triggered.get(car_id)
        if triggered and triggered[0] == state["started_at"]:
            last_mark = max(last_mark, triggered[1])
        crossed_at = end[4]  # When the point after the line was recorded
        if crossed_at - last_mark < AUTO_LAP_MIN_SECONDS:
            continue

        auto_lap_triggered[car_id] = (state["started_at"], crossed_at)
        _, error = change_state(lambda race_state, now: add_lap(race_state, now, car_id, crossed_at))
        if error and not error.startswith("Lap already marked"):
            print(f"Auto lap for {car_id} not marked:", error)
        return
