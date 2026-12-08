// A simple test program for esp now on the receiving side

#include <esp_now.h>
#include <WiFi.h>
#include <esp_wifi.h>

// Must match the struct in test_radio_tx.ino
typedef struct struct_message {
  int a;
} struct_message;

struct_message myData;

// Runs when a packet is received
void OnDataRecv(const uint8_t *mac, const uint8_t *incomingData, int len) {
  Serial.print("Bytes received: ");
  Serial.println(len);

  // Don't read past the end of a packet that's too short
  if (len < (int)sizeof(myData)) {
    return;
  }
  memcpy(&myData, incomingData, sizeof(myData));
  Serial.println(myData.a);
}

void setup() {
  // Initialize Serial Monitor
  Serial.begin(115200);

  // Wifi mode for esp-now
  WiFi.mode(WIFI_STA);

  // Start wifi to set configuration
  if (esp_wifi_start() != ESP_OK) {
    Serial.println("WiFi start failed");
    return;
  }

  // Long range mode, like the car and receiver
  esp_wifi_set_protocol(WIFI_IF_STA, WIFI_PROTOCOL_LR);

  // Override data rate to lowest possible
  //esp_wifi_config_espnow_rate(WIFI_IF_STA, WIFI_PHY_RATE_LORA_250K);

  // Set max power (units of 0.25 dBm, so 80 = 20 dBm)
  esp_wifi_set_max_tx_power(80);

  if (esp_now_init() != ESP_OK) {
    Serial.println("Error initializing ESP-NOW");
    return;
  }

  esp_now_register_recv_cb(esp_now_recv_cb_t(OnDataRecv));
}

void loop() {
  //Serial.println("uhoh");
  //delay(3000);
}
