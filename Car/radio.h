#pragma once

#include <esp_now.h>
#include <WiFi.h>
#include <esp_wifi.h>

#include "packet.h"
#include "status.h"

// Receiver mac address (read it with the print_mac PlatformIO environment)
uint8_t broadcastAddress[] = {0x68, 0xFE, 0x71, 0x0B, 0x6D, 0x68};

// Information needed to talk to the receiver
esp_now_peer_info_t peerInfo;

//// Packet backlog ////
// A ring buffer of packets that haven't been delivered yet. Every packet goes in the end
// of it, and the newest packet is sent from its slot and only removed once its delivery
// is confirmed, so the live data goes first and the older packets fill in afterwards.
// Only loop() touches the backlog
const int backlogSize = 450;          // At 5 messages a second, this will cover 1.5 minutes of blackout
TelemetryPacket backlog[backlogSize]; // Memory is reserved at compile time
int backlogStart = 0;                 // Index of the oldest packet
int backlogCount = 0;

// Only one packet is sent at a time, so the delivery report is always for that packet
bool sendInFlight = false;    // Waiting for the delivery report of a packet
int inFlightPosition = 0;     // Where the packet being sent is, counted from the oldest packet
bool inFlightDropped = false; // The packet being sent was dropped to make room

// onDataSent() runs on the WiFi task, so it only sets these flags for loop() to read
volatile bool sendReported = false;
volatile bool sendSucceeded = false;

// The packet at a position in the backlog, counted from the oldest packet
TelemetryPacket &backlogAt(int position)
{
  return backlog[(backlogStart + position) % backlogSize];
}

void dropOldestPacket()
{
  backlogStart = (backlogStart + 1) % backlogSize;
  backlogCount--;

  // Every packet is now one position closer to the start. If the dropped packet
  // is the one being sent, its delivery report must not remove another packet
  if (sendInFlight && !inFlightDropped)
  {
    if (inFlightPosition == 0)
    {
      inFlightDropped = true;
    }
    else
    {
      inFlightPosition--;
    }
  }

  Serial.println("Transmit backlog full, dropped oldest packet");
}

// Add a packet to the end of the backlog, dropping the oldest packet if it's full
void queuePacket(const TelemetryPacket &packet)
{
  if (backlogCount >= backlogSize)
  {
    dropOldestPacket();
  }
  // The packet before this one isn't the newest anymore, so if it's sent from now on it's late
  if (backlogCount > 0)
  {
    backlogAt(backlogCount - 1).late = true;
  }
  backlogAt(backlogCount) = packet;
  backlogCount++;
}

// Remove the packet at a position, moving back any newer packets to close the gap
void removePacket(int position)
{
  for (int i = position; i < backlogCount - 1; i++)
  {
    backlogAt(i) = backlogAt(i + 1);
  }
  backlogCount--;
}


//// ESP-NOW ////
// Runs on the WiFi task, so it only records the result for checkDelivery()
void onDataSent(const uint8_t *macAddr, esp_now_send_status_t status)
{
  sendSucceeded = (status == ESP_NOW_SEND_SUCCESS);
  sendReported = true;
}

void initRF()
{
  // Wifi mode for esp-now
  WiFi.mode(WIFI_STA);

  // Start wifi to set configuration
  if (esp_wifi_start() != ESP_OK)
  {
    fatalError("WiFi start failed");
  }

  // Long range mode. The receiver must use the same protocol to hear the car
  esp_wifi_set_protocol(WIFI_IF_STA, WIFI_PROTOCOL_LR);

  // Override data rate to lowest possible
  // esp_wifi_config_espnow_rate(WIFI_IF_STA, WIFI_PHY_RATE_LORA_250K);

  // Set max power (units of 0.25 dBm, so 80 = 20 dBm)
  esp_wifi_set_max_tx_power(80);

  if (esp_now_init() != ESP_OK)
  {
    fatalError("Error initializing ESP-NOW");
  }

  // Register for send callback to get status of packet delivery
  // (The cast covers the callback signature differing between ESP32 core versions,
  // the first argument isn't used)
  esp_now_register_send_cb(esp_now_send_cb_t(onDataSent));

  memcpy(peerInfo.peer_addr, broadcastAddress, 6);
  peerInfo.channel = 0;
  peerInfo.encrypt = false;

  if (esp_now_add_peer(&peerInfo) != ESP_OK)
  {
    fatalError("Failed to add esp_now peer");
  }
}

// Send the newest packet in the backlog, unless one is already being sent
void transmitData()
{
  if (sendInFlight || backlogCount == 0)
  {
    return;
  }

  // Set the flags first, the delivery report can come in at any time after the send
  sendReported = false;
  inFlightDropped = false;
  inFlightPosition = backlogCount - 1;
  sendInFlight = true;

  // Send it! (esp_now_send() makes its own copy of the packet)
  TelemetryPacket &packet = backlogAt(inFlightPosition);
  digitalWrite(dataLight, HIGH);
  esp_err_t result = esp_now_send(broadcastAddress, (uint8_t *)&packet, sizeof(TelemetryPacket));
  digitalWrite(dataLight, LOW);

  if (result != ESP_OK)
  {
    // No delivery report is coming, it stays in the backlog to be sent again
    sendInFlight = false;
    warning("Error transmitting data");
  }
}

// Handle the delivery report of the packet being sent, if it has come in
void checkDelivery()
{
  if (!sendInFlight || !sendReported)
  {
    return;
  }

  if (sendSucceeded)
  {
    // Delivered, so remove it from the backlog (unless it was already dropped)
    if (!inFlightDropped)
    {
      removePacket(inFlightPosition);
    }
    Serial.println("Delivery Success");
  }
  else
  {
    // Not received, it stays in the backlog to be sent again
    Serial.printf("Delivery Fail, %d packets waiting\n", backlogCount);
  }

  sendInFlight = false;
}
