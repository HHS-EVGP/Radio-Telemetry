// Car data board: reads the Cycle Analyst, GPS, IMU, and analog sensors, logs each
// packet to the SD card, and sends it to the base station receiver over ESP-NOW
//
// The code is split into headers next to this sketch, all included only from here:
//   packet.h   TelemetryPacket (shared with BaseStation/receiver.ino) and carData
//   status.h   Status lights, warning() and fatalError()
//   sensors.h  IMU, GPS, Cycle Analyst, and analog readings
//   battery.h  Energy used and the battery health estimate
//   radio.h    ESP-NOW and the backlog of undelivered packets
//   sdlog.h    SD card logging

// Change this to REDCAR/BLUECAR to select car settings (if you're using Arduino IDE)
// (PlatformIO sets it with build_flags in the car_blue/car_red environments)
#if !defined(BLUECAR) && !defined(REDCAR)
#define BLUECAR
#endif

#include "packet.h"
#include "status.h"
#include "sensors.h"
#include "battery.h"
#include "radio.h"
#include "sdlog.h"

// millis() of the last complete set of UART data, for the "no data" warning
unsigned long uartWarnTimer = 0;

void setup()
{
  // Start usb serial
  Serial.begin(115200);

  // Set first so errors during setup can light the error light
  initStatusLights();

  initRF();
  initCA();
  initGPS();
  initIMU();
  initSD();
  initADCs();

  // Load the saved energy totals and start the first battery estimate window
  initEnergy();
  resetBatteryWindow();

  // Throw away anything received during setup
  while (caSerial.available())
    caSerial.read();
  while (Serial2.available())
    Serial2.read();

  // Memory check to see how big backlogSize can be
  Serial.printf("Free heap: %u bytes, largest block: %u bytes\n", ESP.getFreeHeap(), ESP.getMaxAllocHeap());
}

void loop()
{
  // Timing is based off of GPS and CA messages
  // Each loop reads incoming characters until both have a complete message
  readCA();
  char c = gps.read();

  // Remove the last packet from the backlog if it was delivered
  checkDelivery();

  // Log gps message if needed
  if (uartDebug && c)
  {
    Serial.write(c);
  }

  // If we don't have a CA or a GPS message, wait
  if (!gps.newNMEAreceived() || !haveCA)
  {
    // Send a warning if it has been over a second since complete data
    if (millis() - uartWarnTimer >= 1000)
    {
      warning("Over 1 second since last full UART!");
      uartWarnTimer = millis();
    }

    // While idle, send the next packet from the backlog (if the last send has been reported)
    transmitData();
    return;
  }

  // Log when we got complete UART data
  uartWarnTimer = millis();

  // Get data
  getIMU();
  getGPS();
  getCA();
  getAnalog();

  // Values calculated from the CA data
  updateEnergy();
  updateBatteryEstimate();

  // Output the data for debug
  Serial.println(packetToString(carData));
  Serial.println();

  // Transmit and write data
  writeData();
  queuePacket(carData);
  transmitData();
}
