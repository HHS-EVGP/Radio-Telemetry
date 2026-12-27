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

//// Battery health estimate (resting voltage and internal resistance) ////
// Fit voltage = restVoltage - resistance * current over a rolling window of the newest samples
const int battWindowSize = 300;     // Samples in the window. At 5 samples/s this is a 1 minute
const int battMinSamples = 150;     // Needed before the first estimate
const float battMinCurrentStd = 4;  // The regression enough change in current to get a good line
const float battMinR2 = 0.6;        // How cleanly the line has to fit
const float battMinVoltage = 5;     // Volts, at or below this the CA isn't reading the pack
const float battStoppedSpeed = 3;   // mph, below which the car is counted as stopped
const float battStoppedCurrent = 1; // Amps

// Ring buffer of the window's samples
float battCurrents[battWindowSize];
float battVoltages[battWindowSize];
int battNextSample = 0;
int battSampleCount = 0;

void addBatterySample(float current, float voltage)
{
  battCurrents[battNextSample] = current;
  battVoltages[battNextSample] = voltage;
  battNextSample = (battNextSample + 1) % battWindowSize;
  if (battSampleCount < battWindowSize)
  {
    battSampleCount++;
  }
}

// Linear regression of voltage against current over the window. The slope of the line is
// -resistance, and the voltage at 0 current is the resting voltage. The estimate is only
// updated if the data has enough spread and fits the line well enough
void estimateBattery()
{
  if (battSampleCount < battMinSamples)
    return;

  // Calculate mean voltage and current
  double meanI = 0;
  double meanV = 0;
  for (int i = 0; i < battSampleCount; i++)
  {
    meanI += battCurrents[i];
    meanV += battVoltages[i];
  }
  meanI /= battSampleCount;
  meanV /= battSampleCount;

  // Sums of squared differences from the means:
  // sii = Σ(I - meanI)², svv = Σ(V - meanV)², siv = Σ(I - meanI)(V - meanV)
  double sii = 0;
  double svv = 0;
  double siv = 0;
  for (int i = 0; i < battSampleCount; i++)
  {
    double diffI = battCurrents[i] - meanI;
    double diffV = battVoltages[i] - meanV;
    sii += diffI * diffI;
    svv += diffV * diffV;
    siv += diffI * diffV;
  }

  double currentStd = sqrt(sii / battSampleCount);
  if (currentStd < battMinCurrentStd || svv <= 0)
    return;

  // R² (0 to 1) is how much of the voltage change is explained by the current
  double r2 = siv * siv / (sii * svv);
  if (r2 < battMinR2)
    return;

  // Least squares line: V = restVoltage - slope * I
  double slope = siv / sii;
  carData.restVoltage = meanV - slope * meanI;
  carData.resistance = -slope;
}

// Add the newest current and voltage to the window, and update the estimate
// The last good estimate is kept until a new one passes the checks
void updateBatteryEstimate()
{
  float current = carData.current;
  float voltage = carData.voltage;
  if (isnan(current) || isnan(voltage) || voltage <= battMinVoltage)
    return;

  // Ignore data points where the car is stopped because the battery's
  // acid diffusion recovery would be interpreted as increased resistance
  if (carData.speed < battStoppedSpeed && current < battStoppedCurrent)
    return;

  addBatterySample(current, voltage);
  estimateBattery();
}
