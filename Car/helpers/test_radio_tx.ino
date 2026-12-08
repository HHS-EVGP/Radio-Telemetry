// A simple test program for esp now on the transmitting side

#include <esp_now.h>
#include <WiFi.h>
#include <esp_wifi.h>

// MAC address of the test receiver board (running test_radio_rx.ino), not the base station receiver
uint8_t broadcastAddress[] = {0x68, 0xfe, 0x71, 0x0c, 0xa9, 0x20};

// Must match the struct in test_radio_rx.ino
typedef struct struct_message {
  int a;
} struct_message;

struct_message myData;

esp_now_peer_info_t peerInfo;

// Print whether the receiver got the packet
void OnDataSent(const uint8_t *mac_addr, esp_now_send_status_t status) {
  Serial.println(status == ESP_NOW_SEND_SUCCESS ? "Delivery Success" : "Delivery Fail");
}

void setup() {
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

  // Init ESP-NOW
  if (esp_now_init() != ESP_OK) {
    Serial.println("Error initializing ESP-NOW");
    return;
  }

  // Register for send callback to get status of packet delivery
  esp_now_register_send_cb(esp_now_send_cb_t(OnDataSent));

  // Register peer
  memcpy(peerInfo.peer_addr, broadcastAddress, 6);
  peerInfo.channel = 0;
  peerInfo.encrypt = false;

  // Add peer
  if (esp_now_add_peer(&peerInfo) != ESP_OK) {
    Serial.println("Failed to add esp_now peer");
  }

  myData.a = 0;
}

void loop() {

  // Transmit data
  esp_err_t result = esp_now_send(broadcastAddress, (uint8_t *) &myData, sizeof(myData));

  if (result == ESP_OK) {
    Serial.println("Sent with success");
    myData.a += 1;
  }
  else {
    Serial.println("Error sending the data");
  }
  delay(200);
}
