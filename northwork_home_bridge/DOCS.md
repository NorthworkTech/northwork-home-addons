# Northwork Home Bridge

## Set up

1. In Northwork Home, open **Connections → Connect Home Assistant** and copy the bridge token. It is shown once.
2. Paste the token into this add-on's **northwork_token** option and start the add-on.
3. Back in Northwork Home, choose **Choose devices** and pick what to bring in. Home Assistant areas become rooms.

## What it shares

Only supported entities, with only the attributes Northwork Home uses: lights, switches, fans, locks, climate,
covers, door, window, motion and moisture sensors, and temperature and humidity sensors. Nothing else leaves your home.

## What it can do

Only these service calls, and only when you use Northwork Home: turn lights, switches and fans on or off, set fan
speed, lock and unlock, set climate mode and temperature, and open, close or position covers. Anything else is refused
by the add-on itself.

## Without add-ons (Home Assistant Container or Core)

Run the bridge with Node 22 or later:

```sh
NORTHWORK_TOKEN=nwhb_... HA_URL=http://homeassistant.local:8123 HA_TOKEN=<long-lived access token> node bridge.mjs
```

## Disconnect

Remove the bridge in Northwork Home under **Connections**. The add-on stops on its own. Nothing changes in Home Assistant.
