#!/bin/bash

# Move to the root folder of the project
cd "$(dirname "$0")/.."

# Hotspot settings (IFACE, SSID, and PASSWRD) come from the gitignored wifiConfig.sh
if [ ! -f BaseStation/wifiConfig.sh ]; then
	echo "Missing BaseStation/wifiConfig.sh"
	echo "Please create it and set SSID, PASSWRD, and IFACE"
	exit 1
fi
source BaseStation/wifiConfig.sh

# Stop the webserver and hotspot when the script ends
cleanup() {
	echo "Stopping webserver..."
	[ -n "$GUNICORN_PID" ] && kill "$GUNICORN_PID" 2>/dev/null

	echo "Turning off hotspot..."
	nmcli connection down Hotspot
	nmcli connection delete Hotspot
}
trap cleanup EXIT

# Clear any hotspot connection and create a new one
nmcli connection delete Hotspot 2>/dev/null
nmcli device wifi hotspot ifname "$IFACE" ssid "$SSID" password "$PASSWRD"

# Activate the python environment
source ./pyenv/bin/activate

# Start the redis server if needed
if [ "$(redis-cli ping)" != "PONG" ]; then
	redis-server --daemonize yes --bind 127.0.0.1 -::1

	# Wait for it to accept connections, since the webserver can't start without it
	for _ in {1..50}; do
		[ "$(redis-cli ping 2>/dev/null)" = "PONG" ] && break
		sleep 0.1
	done
fi

# Start the webserver in the background and station.py in the foreground
gunicorn -k gevent -w 2 --worker-connections 1000 BaseStation.frontend.webserver:app -b 0.0.0.0:5000 &
GUNICORN_PID=$!
python BaseStation/station.py
