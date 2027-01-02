# Race strategy math: how the energy used compares to the budget, and the speed that would use it up right at the
# end of the race. The dashboard (timing events) and the laps page both get their numbers from here.
# The settings are in common.py. This only does math, so it doesn't import the other webserver files

import math
import statistics

from BaseStation.common import BUDGET_AH, BUDGET_WH, RACE_SECONDS, WH_PER_MILE_INTERCEPT, WH_PER_MILE_SLOPE

MIN_PROJECTION_SECONDS = 30  # Race time before projections are given, because they are too noisy at first
MIN_REMAINING_SECONDS = 15  # The allowed power would grow without limit as the time left reaches 0


def allowed_power(wh, race_seconds_elapsed):
    # Average power (W) that uses up the rest of the budget at the end of the race, or None without the energy used
    if wh is None or race_seconds_elapsed is None:
        return None
    remaining = max(MIN_REMAINING_SECONDS, RACE_SECONDS - race_seconds_elapsed)
    return max(0.0, BUDGET_WH - wh) / remaining * 3600  # Stops at 0 so it isn't negative after the budget is used


def model_power(mph):
    # Average power a fit on historical data expects at a speed
    # power = mph * Wh per mile = SLOPE * mph^2 + INTERCEPT * mph
    return WH_PER_MILE_SLOPE * mph * mph + WH_PER_MILE_INTERCEPT * mph


def target_speed(power, efficiency=1):
    # Lap speed that would use exactly this much power on average (model_power solved for mph).
    # efficiency scales the fit to how much power the car really used (1 is the fit itself)
    if power is None:
        return None
    a = WH_PER_MILE_SLOPE
    b = WH_PER_MILE_INTERCEPT
    root = b * b + 4 * a * power / efficiency
    if root < 0:
        return None  # The lap put energy back in the battery, so no speed fits it

    return (-b + math.sqrt(root)) / (2 * a)

def lap_rates(lap):
    # Average power and speed of a lap with "seconds", "wh", and "miles". efficiency is its power compared
    # to what the historical data fit expects at its speed. Each is None if it can't be worked out
    rates = {"power": None, "speed": None, "efficiency": None}
    if lap is None or lap["wh"] is None or lap["seconds"] <= 0:
        return rates
    hours = lap["seconds"] / 3600
    rates["power"] = lap["wh"] / hours
    if lap["miles"] is not None and lap["miles"] > 0:
        rates["speed"] = lap["miles"] / hours
        expected = model_power(rates["speed"])
        if expected > 0 and rates["power"] > 0:
            rates["efficiency"] = rates["power"] / expected
    return rates


def typical_efficiency(laps):
    # Median efficiency of the laps, so one unusual lap (a pit stop or traffic) doesn't move the target speed.
    # 1 (the fit itself) if none of them have one
    efficiencies = [lap_rates(lap)["efficiency"] for lap in laps]
    efficiencies = [efficiency for efficiency in efficiencies if efficiency is not None]
    return statistics.median(efficiencies) if efficiencies else 1


def lap_budget(lap):
    # For a lap from race_laps with its energy (lap_energy): the energy the budget allowed for it, and its
    # power as a percent of what the historical data fit expects at its speed
    allowed = allowed_power(lap["startWh"], lap["startT"])
    efficiency = lap_rates(lap)["efficiency"]
    return {
        "whAllowed": allowed * lap["seconds"] / 3600 if allowed is not None else None,
        "vsFit": efficiency * 100 if efficiency is not None else None,
    }


def race_strategy(race_seconds_elapsed, wh, amp_hrs, last_lap, recent_laps, lap_miles):
    # The dashboard's strategy numbers for one car. race_seconds is when its newest packet arrived, so the time and
    # the totals always match (they don't drift while the car is out of range). last_lap, recent_laps, and
    # lap_miles are from lap_metrics
    ready = race_seconds_elapsed >= MIN_PROJECTION_SECONDS
    # Linear projections to the end of the race
    projected_wh = wh / race_seconds_elapsed * RACE_SECONDS if ready and wh is not None else None
    projected_ah = amp_hrs / race_seconds_elapsed * RACE_SECONDS if ready and amp_hrs is not None else None

    # The target is the speed that would use the allowed power at the recent laps' typical efficiency
    rates = lap_rates(last_lap)
    efficiency = typical_efficiency(recent_laps)
    allowed = allowed_power(wh, race_seconds_elapsed)
    target = target_speed(allowed, efficiency)

    # Without the lap's distance, the scaled fit gives the speed that goes with the lap's power
    lap_speed = rates["speed"] if rates["speed"] is not None else target_speed(rates["power"], efficiency)

    return {
        "projectedWh": projected_wh,
        "projectedWhPercent": projected_wh / BUDGET_WH * 100 if projected_wh is not None else None,
        "projectedAh": projected_ah,
        "projectedAhPercent": projected_ah / BUDGET_AH * 100 if projected_ah is not None else None,
        "allowedPower": allowed,
        "lastLapPower": rates["power"],
        "lastLapSpeed": rates["speed"],
        "targetSpeed": target,
        "targetLapSeconds": lap_miles / target * 3600 if target and lap_miles is not None else None,
        # How much faster the last lap was than the target, in mph
        "overTarget": lap_speed - target if lap_speed is not None and target is not None else None,
    }
