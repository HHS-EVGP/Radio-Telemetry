// A simple test program for esp now on the receiving side

#include <esp_now.h>
#include <WiFi.h>
#include <esp_wifi.h>

// Structure example to receive data
// Must match the sender structure
typedef struct struct_message {
  int a;
} struct_message;

// Create a struct_message called myData
struct_message myData;

// callback function that will be executed when data is received
void OnDataRecv(const uint8_t * mac, const uint8_t *incomingData, int len) {
  memcpy(&myData, incomingData, sizeof(myData));
  Serial.print("Bytes received: ");
  Serial.println(len);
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

  // Set low data rate mode
  esp_wifi_set_protocol(WIFI_IF_STA, WIFI_PROTOCOL_LR);

  // Override data rate to lowest possible
  //esp_wifi_config_espnow_rate(WIFI_IF_STA, WIFI_PHY_RATE_LORA_250K);

  // Set max power
  esp_wifi_set_max_tx_power(80); //~20 dbm

  // Init ESP-NOW
  if (esp_now_init() != ESP_OK) {
    Serial.println("Error initializing ESP-NOW");
  }

  // Once ESPNow is successfully Init, we will register for recv CB to
  // get recv packer info
  esp_now_register_recv_cb(esp_now_recv_cb_t(OnDataRecv));
}

void loop() {
  //Serial.println("uhoh");
  //delay(3000);
}
