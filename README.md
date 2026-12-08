# EVGP Data Collection and Visualization System

This project is a data collection and visualization system for an electric race car using two ESP32s and a computer. Data is collected, logged, transmitted over radio, and visualized in real time.

### Learn more [about us](https://hhsevgp.org)

### Check out our [data archive](https://github.com/HHS-EVGP/Data-Archive)

## Building the System

### System Structure

An ESP32-powered data board on the car collects data from various points, logs the data on an SD card, and transmits it live using [ESP-NOW](https://www.espressif.com/en/solutions/low-power-solutions/esp-now).

#### Points of Data Collected
- Serial output from the Cycle Analyst
    - Amp-hours
    - Voltage
    - Current
    - Speed
    - Distance
- Calculated using Ohm's Law
    - Watt-hours
    - Resting Voltage
    - Internal Resistance
- Adafruit Featherwing GPS (Mercator projection)
    - GPS fix
    - GPS X
    - GPS Y
- Analog Readings
    - Throttle
    - Brake
    - Motor Temperature
    - 4 Battery Temperatures
- Adafruit 10DOF IMU
    - Ambient Temperature
    - Roll
    - Pitch
    - Heading
    - Altitude

Another ESP32 receives the message and passes it to a computer. The computer then hosts a web page and Wi-Fi hotspot that provides a live dashboard of the data.

### Assembling the PCB

We have designed our own Printed Circuit Board to connect all the data collection modules on the car. You can find the design [here](https://github.com/HHS-EVGP/PCB-Designs), along with information about ordering the board and sourcing all its required components.

## Running the System

### Software Requirements

To program both ESP32s, you can use either [PlatformIO](https://platformio.org/) (advanced, but better) or Arduino IDE.

#### Using PlatformIO

[PlatformIO](https://docs.platformio.org/) builds the same Arduino sketches from the command line or VS Code. Libraries, the ESP32 core (Arduino-ESP32 3.3.13), and toolchains are downloaded automatically from what is listed in `platformio.ini`.

1. Install the [PlatformIO IDE extension](https://marketplace.visualstudio.com/items?itemName=platformio.platformio-ide) for VS Code and open the repository folder. The extension installs PlatformIO Core into `~/.platformio`. To use PlatformIO without VS Code, run the [installer script](https://docs.platformio.org/en/latest/core/installation/methods/installer-script.html) instead (`python3 get-platformio.py`).
2. To use `pio` in a terminal, add it to your `PATH` (for example in `~/.bashrc` on Linux):

       export PATH="$PATH:$HOME/.platformio/penv/bin"

3. On Linux, your user needs to be in the `dialout` group to access serial ports (`sudo usermod -aG dialout $USER`, then log out and back in).

Each firmware has its own environment:

| Environment | Sketch | Board |
| --- | --- | --- |
| `receiver` | `BaseStation/receiver.ino` | Base station ESP32 |
| `car_blue` | `Car/collector.ino` (built with `-DBLUECAR`) | Blue car ESP32 |
| `car_red` | `Car/collector.ino` (built with `-DREDCAR`) | Red car ESP32 |
| `cadummy` | `Car/helpers/cadummy.ino` | Pro Micro that fakes the Cycle Analyst |
| `print_mac` | `Car/helpers/printMac.ino` | Any ESP32 (prints its MAC address) |
| `test_radio_rx` | `Car/helpers/test_radio_rx.ino` | ESP32 receiving ESP-NOW test packets |
| `test_radio_tx` | `Car/helpers/test_radio_tx.ino` | ESP32 sending ESP-NOW test packets |

Common commands, run from the repository root:

    pio run -e receiver                 # build (only what changed)
    pio run -e receiver -t upload       # build then flash
    pio run                             # build every environment (can take a long time)

Add `--upload-port /dev/ttyUSB#` when more than one board is plugged in.

To read serial output, [`tio`](https://github.com/tio/tio) is a simple and effective tool.

```
tio /dev/ttyUSB#.
```

#### Using Arduino IDE

> **Caution:** Arduino IDE requires that each sketch goes in its own folder with the same name, so be sure to separate the various .ino files under `Car/` before trying to open them. `collector.ino` needs the `.h` files next to it (`packet.h`, `status.h`, `sensors.h`, `battery.h`, `radio.h`, `sdlog.h`) copied into its folder too

Install the `esp32` board package by Espressif and the following libraries:
- `7Semi-ADS1xx5`
- `Adafruit 10DOF`
- `Adafruit GPS Library`
- `ArduinoJson`
> Be sure to install all dependencies when prompted

To pick the car, change `#define BLUECAR` to `#define REDCAR` in `Car/collector.ino`.

Car IDs are set in `Car/packet.h`, and must match `CARS` in `BaseStation/common.py`.

#### On the Base Station
Create a Python virtual environment and install the following with pip:
- `pyserial`
- `flask`
- `flask-sse`
- `redis`
- `gevent`
- `gunicorn`

Additionally, you need to install Redis with apt:

    sudo apt install redis

### Starting the car

After the PCB is assembled, everything is wired properly, and both ESP32s are programmed, the data system should just start up once powered.

The white light indicates power, the red light indicates an error, and the green light indicates a data point was logged.

> Note: For accurate measurements, the electrical systems of the board and the car need to share a common ground. This can be done by running a wire from the ground of the motor controller and soldering it to a ground pad of the barrel jack. A dedicated ground terminal will be added to next year's board.

### Starting the Base Station

The easiest way to get started is to clone the repository:

    git clone https://github.com/HHS-EVGP/Radio-Telemetry.git

Next you need to set up the Python environment.

    cd Radio-Telemetry
    python -m venv pyenv
    source pyenv/bin/activate
    pip install pyserial flask flask-sse redis gevent gunicorn

Create two config files in `BaseStation/` (both are gitignored):

- `wifiConfig.sh`, which defines your hotspot information for the startup script:

      IFACE="wlan0"
      SSID="EVGP"
      PASSWRD="your-password"

- `authCode.txt`, which holds the access code needed to control the race and laps from the dashboard. Without it, race control stays locked.

At this point, if you are using Linux, you can simply run the startup script. Plug in the programmed receiver ESP32 first.

    BaseStation/startup.sh

The startup script runs `BaseStation/station.py`, which is used alongside the esp32 receiver. Alternatively, you can run `BaseStation/dummydata.py`, which sends plausible data to the frontend for testing.

Now the server should be running, and you can go to its IP address on **port 5000** in a web browser. Some example addresses include:

- `127.0.0.1:5000` (localhost)
- `10.42.0.1:5000` (default NetworkManager hotspot IP)
- `192.168.0.143:5000`

If you have issues connecting from another device, check your firewall rules.

### Running on other platforms
This system has only been tested on Linux Mint 22.3 (based on Ubuntu 24.04), but it should, in theory, work on any platform as long as you install all the aforementioned dependencies and do not use the startup script. For reference, here is what the startup script does:

- Creates a Wi-Fi hotspot using NetworkManager (this can be done through most system settings or skipped)
- Starts the Redis server (you will have to figure out how to install this on your own)
- Starts the web server and station Python programs (if you have a properly set up virtual environment, this should just work)

## Acknowledgements

Special thanks to our sponsors, Harrisonburg City Public Schools, the Governor's STEM Academy, and all the hardworking organizers who make this competition possible!

*This project is licensed under the MIT license.*
