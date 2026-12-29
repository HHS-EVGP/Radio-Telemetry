#pragma once

// Car IDs are also the database table names (CARS in BaseStation/common.py)
#ifdef BLUECAR
#define CAR_ID "blue_445"
#endif
#ifdef REDCAR
#define CAR_ID "red_111"
#endif
// The receiver defines neither car, it gets the ID from each packet
#ifndef CAR_ID
#define CAR_ID ""
#endif

// Shared by the car and BaseStation/receiver.ino
typedef struct TelemetryPacket
{
  // Car ID is a fixed array of bytes since a regular String is just a pointer
  char id[12] = CAR_ID;

  double timestamp = NAN; // Unix time in seconds, NAN until the GPS gives a time

  // CA
  float ampHrs;
  float voltage;
  float current;
  float speed;
  float distance;

  // Calculated on the car from the CA data
  float wattHrs = 0;       // Integrated from voltage and the CA's amp hours, saved to flash
  float restVoltage = NAN; // Estimated open circuit voltage, NAN until the first good estimate
  float resistance = NAN;  // Estimated pack + wiring resistance in ohms

  // GPS
  bool fix;
  double gpsX;
  double gpsY;

  // Analog
  float throttle;
  float brake;
  float motorTemp;
  float batt1;
  float batt2;
  float batt3;
  float batt4;

  // IMU
  float ambientTemp;
  float roll;
  float pitch;
  float heading;
  float altitude;
  float accelX; // Forward
  float accelY; // Left
  float accelZ; // Up

  // Radio
  bool late = false; // A newer packet was recorded before this one was delivered, set by queuePacket()
} TelemetryPacket;

// The current data that all functions update
TelemetryPacket carData;
