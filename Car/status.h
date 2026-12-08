#pragma once

// Status lights
const int dataLight = 25;
const int errorLight = 26;

void initStatusLights()
{
  pinMode(errorLight, OUTPUT);
  pinMode(dataLight, OUTPUT);
}

// Turn on the error light and stop everything
void fatalError(String message)
{
  Serial.println(message);

  digitalWrite(errorLight, HIGH);
  while (true)
  {
    delay(100);
  }
}

// Print the message and blink the error light
void warning(String message)
{
  Serial.println(message);

  // "You have a message"
  digitalWrite(errorLight, HIGH);
  delay(20);
  digitalWrite(errorLight, LOW);
}
