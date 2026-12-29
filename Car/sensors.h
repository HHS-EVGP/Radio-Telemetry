#pragma once

#include <Wire.h>
#include <time.h>

#include <Adafruit_Sensor.h>
#include <Adafruit_LSM303_U.h>
#include <Adafruit_BMP085_U.h>
#include <Adafruit_L3GD20_U.h>
#include <Adafruit_10DOF.h>
#include <Adafruit_GPS.h>
#include <7semi_ADS1xx5.h>

#include "packet.h"
#include "status.h"

// Echo the raw GPS and CA serial data to the USB serial
const bool uartDebug = true;


//// IMU ////
// Assign a unique ID to the IMU sensors
Adafruit_10DOF dof = Adafruit_10DOF();
Adafruit_LSM303_Accel_Unified accel = Adafruit_LSM303_Accel_Unified(30301);
Adafruit_LSM303_Mag_Unified mag = Adafruit_LSM303_Mag_Unified(30302);
Adafruit_BMP085_Unified bmp = Adafruit_BMP085_Unified(18001);

// Use the average sea level pressure
float seaLevelPressure = SENSORS_PRESSURE_SEALEVELHPA;

// IMU mounting offsets
const float pitchOffset = 123.25;
const float rollOffset = 25;
const float headingOffset = 0;

// The car's axes as seen by the IMU, set by initIMUOffsets()
float carForward[3];
float carLeft[3];
float carUp[3];

// Since the IMU is tilted, simply subtracting from each angle would affect other axes,
// so we work out the direction of every actual axis
void initIMUOffsets()
{
  float sinPitch = sin(radians(pitchOffset));
  float sinRoll = sin(radians(rollOffset));
  float cosRoll = cos(radians(rollOffset));

  // Determine the x, y, and z ofsets for up
  carUp[0] = sinPitch;
  carUp[1] = sinRoll;
  carUp[2] = sqrt(fmax(0.0, 1 - sinPitch * sinPitch - sinRoll * sinRoll));
  if (cos(radians(pitchOffset)) < 0)
  {
    carUp[2] = -carUp[2]; // Mounted upside down
  }

  // Determine the ofsets for the left and forward axes
  float left[3] = {-sinRoll * carUp[0] / cosRoll, cosRoll, -sinRoll * carUp[2] / cosRoll};
  float forward[3] = {
      left[1] * carUp[2] - left[2] * carUp[1],
      left[2] * carUp[0] - left[0] * carUp[2],
      left[0] * carUp[1] - left[1] * carUp[0]};

  // Turn forward and left by the heading offset
  float sinHeading = sin(radians(headingOffset));
  float cosHeading = cos(radians(headingOffset));
  for (int i = 0; i < 3; i++)
  {
    carForward[i] = forward[i] * cosHeading + left[i] * sinHeading;
    carLeft[i] = left[i] * cosHeading - forward[i] * sinHeading;
  }
}

// Rotate a sensor reading from the IMU's axes to the car's (x forward, y left, z up)
void applyIMUOffsets(sensors_vec_t &reading)
{
  float x = reading.x;
  float y = reading.y;
  float z = reading.z;

  reading.x = x * carForward[0] + y * carForward[1] + z * carForward[2];
  reading.y = x * carLeft[0] + y * carLeft[1] + z * carLeft[2];
  reading.z = x * carUp[0] + y * carUp[1] + z * carUp[2];
}

void initIMU()
{
  initIMUOffsets();

  if (!accel.begin())
  {
    fatalError("IMU Accelerometer Initialization Error");
  }
  if (!mag.begin())
  {
    fatalError("IMU Magnetometer Initialization Error");
  }
  if (!bmp.begin())
  {
    fatalError("IMU Barometer Initialization Error");
  }
}

void getIMU()
{
  sensors_event_t accelEvent;
  sensors_event_t magEvent;
  sensors_event_t bmpEvent;
  sensors_vec_t orientation;

  // Acceleration, pitch, and roll
  accel.getEvent(&accelEvent);
  applyIMUOffsets(accelEvent.acceleration);
  if (dof.accelGetOrientation(&accelEvent, &orientation))
  {
    carData.roll = orientation.roll;
    carData.pitch = orientation.pitch;
    carData.accelX = accelEvent.acceleration.x;
    carData.accelY = accelEvent.acceleration.y;
    carData.accelZ = accelEvent.acceleration.z;
  }
  else
  {
    warning("No Accelerometer Value!");
    carData.roll = carData.pitch = NAN;
    carData.accelX = carData.accelY = carData.accelZ = NAN;
  }

  // Heading
  mag.getEvent(&magEvent);
  applyIMUOffsets(magEvent.magnetic);
  if (dof.magGetOrientation(SENSOR_AXIS_Z, &magEvent, &orientation))
  {
    carData.heading = orientation.heading;
  }
  else
  {
    warning("No Magnetometer value!");
    carData.heading = NAN;
  }

  // Altitude and temperature
  bmp.getEvent(&bmpEvent);
  if (bmpEvent.pressure)
  {
    float temperature; // Ambient temperature in C
    bmp.getTemperature(&temperature);

    carData.ambientTemp = temperature;
    carData.altitude = bmp.pressureToAltitude(seaLevelPressure, bmpEvent.pressure, temperature);
  }
  else
  {
    warning("No Altitude or Temperature value!");
    carData.altitude = carData.ambientTemp = NAN;
  }
}


//// GPS ////
// GPS module on Serial2
Adafruit_GPS gps(&Serial2);
const int gpsRxPin = 16; // EP 8
const int gpsTxPin = 17; // EP 7

// 6378100 meters is the IAU nominal "zero tide" equatorial radius of the earth
const double earthRadius = 6378100;

// Last time read from the GPS, and the millis() when it was read. Used to
// estimate the timestamp when a GPS message can't be parsed
double lastGPSTimestamp = NAN;
unsigned long lastGPSMillis = 0;

void initGPS()
{
  // GPS times are UTC, so make mktime() work in UTC
  setenv("TZ", "UTC0", 1);
  tzset();

  Serial2.begin(9600, SERIAL_8N1, gpsRxPin, gpsTxPin);
  gps.begin(9600);

  delay(500);                                   // Wait for the gps to boot
  gps.sendCommand(PMTK_SET_NMEA_OUTPUT_RMCGGA); // Output RMC and GGA
  gps.sendCommand(PMTK_SET_NMEA_UPDATE_5HZ);    // Output at 5 hz
}

// Expects the TZ environment variable to be set to UTC (done in initGPS())
double toUnixTimestamp(
    int year, int month, int day,
    int hour, int minute, int seconds,
    int milliseconds)
{
  struct tm t = {0};

  t.tm_year = year + 100; // Adafruit GPS gives year as 0-99; t.tm_year is years since 1900
  t.tm_mon = month - 1;   // mktime expects months starting at 0
  t.tm_mday = day;
  t.tm_hour = hour;
  t.tm_min = minute;
  t.tm_sec = seconds;

  time_t unixSec = mktime(&t);
  return (double)unixSec + (milliseconds / 1000.0);
}

double degToRad(double deg)
{
  return (deg / 180) * M_PI;
}

// Parse the GPS sentence that just finished (gps.newNMEAreceived() is true)
void getGPS()
{
  // lastNMEA() also clears newNMEAreceived(), so loop() waits for the next sentence
  bool parsed = gps.parse(gps.lastNMEA());

  // Give a warning if the parse fails after the first second
  // (The gps module spits out some system info at first)
  if (!parsed && millis() > 1000)
  {
    warning("GPS Parse Error!");
  }

  // The year stays 0 until the GPS module has gotten the date from a satellite
  if (parsed && gps.year != 0)
  {
    lastGPSTimestamp = toUnixTimestamp(gps.year, gps.month, gps.day,
                                       gps.hour, gps.minute, gps.seconds,
                                       gps.milliseconds);
    lastGPSMillis = millis();
    carData.timestamp = lastGPSTimestamp;
  }
  else if (!isnan(lastGPSTimestamp))
  {
    // Estimate the timestamp from how long it has been since the last GPS time
    carData.timestamp = lastGPSTimestamp + (millis() - lastGPSMillis) / 1000.0;
  }
  // Otherwise we have never had a GPS time, so the timestamp stays NAN

  carData.fix = parsed && gps.fix;
  if (!carData.fix)
  {
    carData.gpsX = NAN;
    carData.gpsY = NAN;
    return;
  }

  // Mercator project latitude and longitude into x and y (meters)
  double latRad = degToRad(gps.latitudeDegrees);
  double lonRad = degToRad(gps.longitudeDegrees);
  carData.gpsX = earthRadius * lonRad;
  carData.gpsY = earthRadius * log(tan((M_PI / 4) + (latRad / 2))); // in c++ log is natural log
}


//// Cycle Analyst (CA) ////
// Each line is 5 tab separated values: ampHrs\tvoltage\tcurrent\tspeed\tdistance
HardwareSerial caSerial(1);
const int caRxPin = 27;
const int caTxPin = 14;
const int caFieldCount = 5;

// caBuffer collects characters as they arrive. Once a full, valid line is
// received it is copied to caLine, so new characters can't overwrite it before
// it is parsed
#define CA_BUF_SIZE 120
char caBuffer[CA_BUF_SIZE];
char caLine[CA_BUF_SIZE];
uint8_t caIndex = 0;
bool haveCA = false;

void initCA()
{
  caSerial.begin(9600, SERIAL_8N1, caRxPin, caTxPin);
}

// A valid line has exactly one tab between each value
bool verifyTabs(const char *buff)
{
  int count = 0;
  for (; *buff != '\0'; buff++)
  {
    if (*buff == '\t')
    {
      count++;
    }
  }

  return count == caFieldCount - 1;
}

// Read any available characters from the CA, setting haveCA when a full line is ready
void readCA()
{
  while (caSerial.available())
  {
    char c = caSerial.read();

    if (c == '\r')
      continue;

    if (c != '\n')
    {
      // Characters past the end of the buffer are dropped, and the line fails verifyTabs()
      if (caIndex < CA_BUF_SIZE - 1)
      {
        caBuffer[caIndex++] = c;
      }
      continue;
    }

    // End of the line
    caBuffer[caIndex] = '\0';
    caIndex = 0;

    if (uartDebug)
    {
      Serial.println(caBuffer);
    }

    if (verifyTabs(caBuffer))
    {
      strcpy(caLine, caBuffer);
      haveCA = true;
    }
    else
    {
      warning("Invalid CA String");
    }
  }
}

// Parse the line from readCA() into carData. An empty value becomes NAN
void getCA()
{
  float *fields[caFieldCount] = {
      &carData.ampHrs, &carData.voltage, &carData.current, &carData.speed, &carData.distance};

  // strtok() would skip empty values and shift the rest into the wrong fields,
  // so each tab is found and cut off by hand
  char *value = caLine;
  for (int i = 0; i < caFieldCount; i++)
  {
    char *tab = strchr(value, '\t');
    if (tab != NULL)
    {
      *tab = '\0';
    }

    *fields[i] = (*value != '\0') ? atof(value) : NAN;

    if (tab == NULL)
      break;
    value = tab + 1;
  }

  // This line has been used, wait for the next one
  haveCA = false;
}


//// Analog (throttle, brake, thermistors) ////
ADS1xx5_7semi adc1(0x48);
ADS1xx5_7semi adc2(0x49);

// Thermistor values
const float seriesResistor = 13000.0; // Ohms
const float adcMaxReading = 32767.0;  // Highest raw reading of the ADCs
// Steinhart-Hart coefficients
const float steinhartA = 1.009249522e-03;
const float steinhartB = 2.378405444e-04;
const float steinhartC = 2.019202697e-07;
// Readings outside this range (°C) are treated as no thermistor, since an unplugged thermistor sometimes floats
const float thermistorMinC = -10;
const float thermistorMaxC = 150;

// Pedal calibration: raw ADC readings at each end of the pedal's travel
const long throttleRawMin = 0;
const long throttleRawMax = 21298;
const long brakeRawReleased = 2600; // The brake sensor reads backwards
const long brakeRawPressed = 420;

void initADCs()
{
  if (!adc1.begin())
  {
    fatalError("ADC1 Initialization Error");
  }

  if (!adc2.begin())
  {
    fatalError("ADC2 Initialization Error");
  }

  // Set the voltage measurement range between 0 and 4.096v
  adc1.setRefV(PGA_4_096V);
  adc2.setRefV(PGA_4_096V);
}

// Convert a raw ADC reading of a thermistor voltage divider into degrees C
// The thermistor is on the high side of the divider and seriesResistor is on the low side
// This assumes the divider is powered by the ADC's full scale voltage (4.096v) // TODO: Fix this
float thermistor(float rawReading)
{
  // At either end of the range the resistance is 0 or infinite (shorted or unplugged)
  if (rawReading <= 0 || rawReading >= adcMaxReading)
  {
    return NAN;
  }

  // Solve the voltage divider for the thermistor's resistance
  float resistance = seriesResistor * (adcMaxReading / rawReading - 1);

  // Steinhart-Hart equation gives the temperature in Kelvin
  float logR = logf(resistance);
  float kelvin = 1.0f / (steinhartA + steinhartB * logR + steinhartC * powf(logR, 3));

  float celsius = kelvin - 273.15;
  if (celsius < thermistorMinC || celsius > thermistorMaxC)
  {
    return NAN;
  }
  return celsius;
}

// Scale a raw pedal reading to 0 (released) through 1000 (fully pressed)
// map() doesn't limit its output, so readings past the calibration points are clamped
float pedal(long raw, long rawReleased, long rawPressed)
{
  return constrain(map(raw, rawReleased, rawPressed, 0, 1000), 0, 1000);
}

void getAnalog()
{
  carData.throttle = pedal(adc2.readRawCH(0), throttleRawMin, throttleRawMax);
  carData.brake = pedal(adc2.readRawCH(1), brakeRawReleased, brakeRawPressed);

  carData.motorTemp = thermistor(adc2.readRawCH(2));
  carData.batt1 = thermistor(adc1.readRawCH(0));
  carData.batt2 = thermistor(adc1.readRawCH(1));
  carData.batt3 = thermistor(adc1.readRawCH(2));
  carData.batt4 = thermistor(adc1.readRawCH(3));
}
