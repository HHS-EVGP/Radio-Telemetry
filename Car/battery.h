#pragma once

#include <Preferences.h>

#include "packet.h"

//// Energy used ////
// Energy totals, saved to the ESP32's internal flash so a reboot mid race picks up where it left off
Preferences energyPrefs;
const float caResetAh = 0.5;                    // A drop in amp hours bigger than this means the CA was reset
const unsigned long energySaveInterval = 30000; // ms between saves to flash
unsigned long energySaveTimer = 0;
double wattHrsTotal = 0; // Kept as a double so small steps aren't lost to rounding
float lastAmpHrs = NAN;
float lastVoltage = NAN;

void initEnergy()
{
  energyPrefs.begin("energy", false);
  wattHrsTotal = energyPrefs.getDouble("wattHrs", 0);
  lastAmpHrs = energyPrefs.getFloat("ampHrs", NAN);
  carData.wattHrs = wattHrsTotal;
}

// Integrate voltage over the change in the CA's amp hours. Using the CA's own amp
// hour counter means CA lines that are skipped, or time the car was off, still count
void updateEnergy()
{
  float ampHrs = carData.ampHrs;
  float voltage = carData.voltage;
  if (isnan(ampHrs) || isnan(voltage))
    return;

  bool caWasReset = ampHrs < lastAmpHrs - caResetAh;
  if (isnan(lastAmpHrs) || caWasReset)
  {
    // No saved total, or the CA's amp hours were reset, so start over. Any amp hours
    // the CA already counted are estimated at the current voltage
    wattHrsTotal = ampHrs * voltage;
  }
  else
  {
    // Average with the last voltage, or use the current if the car just started
    float avgVoltage = isnan(lastVoltage) ? voltage : (voltage + lastVoltage) / 2;
    wattHrsTotal += (ampHrs - lastAmpHrs) * avgVoltage;
  }

  lastAmpHrs = ampHrs;
  lastVoltage = voltage;
  carData.wattHrs = wattHrsTotal;

  if (millis() - energySaveTimer >= energySaveInterval)
  {
    energyPrefs.putDouble("wattHrs", wattHrsTotal);
    energyPrefs.putFloat("ampHrs", ampHrs);
    energySaveTimer = millis();
  }
}


//// Battery health estimate ////
// Fit voltage = restVoltage - resistance * current over windows of data
// (from the 2025-26 race analysis, this showed the voltage collapse about 8 minutes early)
const unsigned long battWindow = 30000; // ms of data per estimate
const int battMinSamples = 40;
const float battMinCurrentStd = 4; // Amps, needs enough change in current to see the sag
const float battMinR2 = 0.6;       // How cleanly the line has to fit
const float battMinVoltage = 5;    // Volts, at or below this the CA isn't reading the pack

// Running sums of current (I) and voltage (V) over the window, so it doesn't need to store every sample
unsigned long battWindowStart = 0;
int battSampleCount = 0;
double battSumI = 0;
double battSumV = 0;
double battSumII = 0;
double battSumVV = 0;
double battSumIV = 0;

void resetBatteryWindow()
{
  battSampleCount = 0;
  battSumI = battSumV = battSumII = battSumVV = battSumIV = 0;
  battWindowStart = millis();
}

void addBatterySample(float current, float voltage)
{
  battSampleCount++;
  battSumI += current;
  battSumV += voltage;
  battSumII += current * current;
  battSumVV += voltage * voltage;
  battSumIV += current * voltage;
}

// Linear regression of voltage against current over the window. The slope of the line is
// -resistance, and the voltage at 0 current is the resting voltage. The estimate is only
// updated if the data has enough spread and fits the line well enough
void estimateBattery()
{
  if (battSampleCount < battMinSamples)
    return;

  double meanI = battSumI / battSampleCount;
  double meanV = battSumV / battSampleCount;

  // Sums of squared differences from the means, rearranged so they can be found from
  // the running sums: sii = Σ(I - meanI)², svv = Σ(V - meanV)², siv = Σ(I - meanI)(V - meanV)
  double sii = battSumII - battSampleCount * meanI * meanI;
  double svv = battSumVV - battSampleCount * meanV * meanV;
  double siv = battSumIV - battSampleCount * meanI * meanV;

  double currentStd = sqrt(sii / battSampleCount);
  if (currentStd < battMinCurrentStd || svv <= 0)
    return;

  // R² (0 to 1) is how much of the voltage change is explained by the current
  double r2 = siv * siv / (sii * svv);
  if (r2 < battMinR2)
    return;

  // Least squares line: V = restVoltage + slope * I
  double slope = siv / sii;
  carData.restVoltage = meanV - slope * meanI;
  carData.resistance = -slope;
}

// Collect current and voltage, and update the estimate at the end of each window
// The last good estimate is kept until a new one passes the checks
void updateBatteryEstimate()
{
  float current = carData.current;
  float voltage = carData.voltage;
  if (!isnan(current) && !isnan(voltage) && voltage > battMinVoltage)
  {
    addBatterySample(current, voltage);
  }

  if (millis() - battWindowStart < battWindow)
    return;

  estimateBattery();
  resetBatteryWindow();
}
