# signalk-fuel-flow-sim

Simulates a realistic gasoline fuel flow in Signal K and transmits it on NMEA 2000 the way a
Lowrance/Navico Fuel Flow Sensor does: **PGN 127489 (Engine Parameters, Dynamic)** at 1 Hz, with
only the engine instance and fuel rate filled in. Every other field is "not available".

## Engines

**Auto-detect (default):** the plugin looks for every engine that publishes `propulsion.<id>.revolutions`,
for example SKsim's `p0` (Port Engine) and `p1` (Starboard Engine). For each one it follows that RPM and
publishes `propulsion.<id>.fuel.rate` under the same id, plus its own PGN 127489 instance. An id that ends
in a number uses that number as the instance (`p0` = 0, `p1` = 1); other ids get the next free instance.
You can set the instance per engine under **Auto-detect: NMEA 2000 instance per engine**. An engine
whose `propulsion.<id>.state` is `stopped` uses no fuel. Otherwise the last RPM is kept even when updates
stop, unless you set an **RPM timeout** in seconds. SKsim generates its data in the browser, so it only sends while
its web page is open, and browsers slow down background tabs.

**Single engine:** used while auto-detect is off or finds no engines. It runs one of the modes below.

## Single engine modes

- **Auto scenario**: an engine off, cold start, idle, no-wake, getting on plane, cruise, WOT, cruise,
  slowing down, idle loop. Durations are randomised, and cruise RPM wanders a little.
- **Follow RPM**: fuel flow is calculated from an existing RPM path, for example `propulsion.0.revolutions`
  from SKsim. If no RPM arrives for the RPM timeout, the engine counts as stopped.
- **Fixed RPM**: a steady load, useful for checking a display's numbers.

The default curve is shaped like a 150 hp four-stroke outboard, from about 2.5 L/h at idle to about
57 L/h at WOT. The model adds an acceleration spike, a fuel cut when slowing down, extra fuel while
choked on a cold start, sensor smoothing and about 2 % reading noise. Set `wotLph` to match your
engine (rule of thumb for gasoline: about 0.38 L/h per hp).

## Install

**From the App Store (recommended):** in the Signal K admin UI open **App Store > Available**, search for
**Fuel Flow Simulator** (category NMEA 2000 or Utility) and click install. Restart the server when asked.

**From npm on the command line:**

```
cd ~/.signalk                     # Venus OS: /data/conf/signal-k
npm install signalk-fuel-flow-sim
```

**From a local copy** (for development):

```
cd ~/.signalk
npm install /path/to/signalk-fuel-flow-sim
```

Restart Signal K, then enable **Fuel Flow Simulator** under Server > Plugin Config.
The plugin status line shows each engine with its instance, RPM and L/h.

## Publishing a new version (maintainer)

```
npm version patch                 # or minor / major; bumps package.json and tags the commit
npm pack --dry-run                # check that img/icon.png is in the file list
npm publish
git push --follow-tags
```

The Signal K App Store lists new versions from npm on its own. npm search can take a while to show a
new package or version, so it may not appear in the App Store right away.

## Notes

- PGN 127489 only reaches the bus if Signal K has an NMEA 2000 connection that can transmit
  (canboatjs, Actisense NGT-1, Yacht Devices, and so on).
- Do not also convert `propulsion.<id>.fuel.rate` with signalk-to-nmea2000 or Emitter Cannon for the
  same engine, or the bus gets two 127489 streams. Turn off **Transmit PGN 127489** if you would
  rather use those plugins.
- If a real engine gateway already sends 127489 on the same instance, use a different instance.
- The display sees the fuel rate data, but it will not list a "Navico Fuel Flow Sensor" device or show that
  device's calibration pages.
- The display works out trip, tank and season fuel used from the rate, just as it does with the real sensor.
