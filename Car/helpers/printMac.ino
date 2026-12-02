// A simple program to print the mac adress of the ESP32

#include <WiFi.h>

void setup() {
  Serial.begin(115200);

  // Initialize WiFi
  WiFi.mode(WIFI_STA);
  delay(200);

  // Get MAC address
  String mac = WiFi.macAddress();

  // Print it
  Serial.print("ESP32 MAC Address: ");
  Serial.println(mac);
}

void loop() {
}
