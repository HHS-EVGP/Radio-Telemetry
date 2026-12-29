#pragma once

#include <SPI.h>
#include <SD.h>

#include "packet.h"
#include "status.h"

const int sdChipSelect = 5;
const String logFileName = "/evdata.txt";

void initSD()
{
  if (!SD.begin(sdChipSelect))
  {
    fatalError("SD Initialization Error");
  }
}

// One CSV line with every field of the packet, in struct order (except late, which is only for the radio)
String packetToString(const TelemetryPacket &packet)
{
  String s = "";
  s += String(packet.id) + ",";
  s += String(packet.timestamp) + ",";
  s += String(packet.ampHrs) + ",";
  s += String(packet.voltage) + ",";
  s += String(packet.current) + ",";
  s += String(packet.speed) + ",";
  s += String(packet.distance) + ",";
  s += String(packet.wattHrs) + ",";
  s += String(packet.restVoltage, 3) + ",";
  s += String(packet.resistance, 4) + ",";
  s += (packet.fix ? "True" : "False") + String(",");
  s += String(packet.gpsX) + ",";
  s += String(packet.gpsY) + ",";
  s += String(packet.throttle) + ",";
  s += String(packet.brake) + ",";
  s += String(packet.motorTemp) + ",";
  s += String(packet.batt1) + ",";
  s += String(packet.batt2) + ",";
  s += String(packet.batt3) + ",";
  s += String(packet.batt4) + ",";
  s += String(packet.ambientTemp) + ",";
  s += String(packet.roll) + ",";
  s += String(packet.pitch) + ",";
  s += String(packet.heading) + ",";
  s += String(packet.altitude) + ",";
  s += String(packet.accelX) + ",";
  s += String(packet.accelY) + ",";
  s += String(packet.accelZ);

  return s;
}

// Append the current data to the log file
void writeData()
{
  // Only one file can be open at a time
  File dataFile = SD.open(logFileName, FILE_APPEND);
  if (!dataFile)
  {
    // Keep going without the log, stopping here would also stop the radio in the middle of a race
    warning("Error opening data file");
    return;
  }

  digitalWrite(dataLight, HIGH);
  dataFile.println(packetToString(carData));
  dataFile.close();
  digitalWrite(dataLight, LOW);
}
