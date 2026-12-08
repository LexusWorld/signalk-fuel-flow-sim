'use strict'

const { FuelFlowSim } = require('./sim')

const LPH_TO_M3S = 1 / 3600 / 1000 // Signal K fuel.rate is in m3/s

module.exports = function (app) {
  const plugin = {
    id: 'signalk-fuel-flow-sim',
    name: 'Fuel Flow Simulator (Lowrance-style)',
    description: 'Simulates realistic gasoline fuel flow and transmits it like a Lowrance/Navico Fuel Flow Sensor (PGN 127489, fuel rate only)'
  }

  let timer = null
  let unsubscribes = []

  plugin.schema = {
    type: 'object',
    properties: {
      engineId: { type: 'string', title: 'Signal K engine id (propulsion.<id>)', default: '0' },
      instance: { type: 'number', title: 'NMEA 2000 engine instance (0 = single/port engine)', default: 0 },
      mode: {
        type: 'string',
        title: 'Mode',
        enum: ['auto', 'followRpm', 'manual'],
        enumNames: ['Auto scenario (off, idle, no-wake, plane, cruise, WOT, ...)', 'Follow an RPM path (e.g. from SKsim)', 'Fixed RPM'],
        default: 'auto'
      },
      rpmPath: { type: 'string', title: 'RPM path for "Follow RPM" mode (Hz, Signal K units)', default: 'propulsion.0.revolutions' },
      manualRpm: { type: 'number', title: 'RPM for "Fixed RPM" mode', default: 3500 },
      idleRpm: { type: 'number', title: 'Idle RPM', default: 750 },
      maxRpm: { type: 'number', title: 'Max (WOT) RPM', default: 5800 },
      idleLph: { type: 'number', title: 'Fuel flow at idle (L/h)', default: 2.5 },
      wotLph: {
        type: 'number',
        title: 'Fuel flow at WOT (L/h)',
        description: 'Rule of thumb for gasoline: about 0.38 L/h per hp (150 hp is about 57 L/h)',
        default: 57
      },
      curveExponent: { type: 'number', title: 'Fuel curve exponent (higher = leaner at low RPM, typical 1.5 to 2)', default: 1.7 },
      noisePercent: { type: 'number', title: 'Sensor noise (% of reading)', default: 2 },
      timeScale: { type: 'number', title: 'Time scale (1 = real time, 10 = scenario runs 10x faster)', default: 1 },
      publishRpm: { type: 'boolean', title: 'Also publish simulated RPM to Signal K (auto/fixed modes)', default: false },
      emitN2K: {
        type: 'boolean',
        title: 'Transmit PGN 127489 on NMEA 2000 directly (like the Lowrance sensor)',
        description: 'Turn off if you prefer signalk-to-nmea2000 / Emitter Cannon to convert fuel.rate. Never use both for the same engine.',
        default: true
      }
    }
  }

  plugin.start = function (options) {
    const o = Object.assign({}, defaults(), options)
    const sim = new FuelFlowSim(o)
    const base = `propulsion.${o.engineId}`

    let extRpm = null
    let extRpmTime = 0
    if (o.mode === 'followRpm') {
      unsubscribes.push(
        app.streambundle.getSelfStream(o.rpmPath).onValue(hz => {
          extRpm = typeof hz === 'number' ? hz * 60 : null
          extRpmTime = Date.now()
        })
      )
    }

    const tickMs = 1000 // 127489 is a 1 Hz PGN
    const substeps = 10
    timer = setInterval(() => {
      try {
        // RPM data older than 5 s counts as engine stopped
        const rpmIn = Date.now() - extRpmTime > 5000 ? null : extRpm
        let r
        const dt = (tickMs / 1000) * o.timeScale / substeps
        for (let i = 0; i < substeps; i++) r = sim.step(dt, rpmIn)

        const values = [{ path: `${base}.fuel.rate`, value: r.lph * LPH_TO_M3S }]
        if (o.publishRpm && o.mode !== 'followRpm') {
          values.push({ path: `${base}.revolutions`, value: r.rpm / 60 })
        }
        app.handleMessage(plugin.id, { updates: [{ values }] })

        if (o.emitN2K) {
          // Only instance and fuel rate are set, like the real sensor; canboatjs
          // fills every other field with "not available".
          // Both the field id and the field name are given so that old and new
          // canboatjs versions both find them.
          app.emit('nmea2000JsonOut', {
            pgn: 127489,
            prio: 2,
            dst: 255,
            fields: {
              instance: o.instance,
              Instance: o.instance,
              fuelRate: r.lph,
              'Fuel Rate': r.lph
            }
          })
        }

        app.setPluginStatus(`${r.phase}: ${Math.round(r.rpm)} rpm, ${r.lph.toFixed(1)} L/h`)
      } catch (e) {
        app.setPluginError(e.message)
      }
    }, tickMs)
  }

  plugin.stop = function () {
    if (timer) clearInterval(timer)
    timer = null
    unsubscribes.forEach(f => f())
    unsubscribes = []
  }

  function defaults () {
    const d = {}
    for (const [k, v] of Object.entries(plugin.schema.properties)) d[k] = v.default
    return d
  }

  return plugin
}
