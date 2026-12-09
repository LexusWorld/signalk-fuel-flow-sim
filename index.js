'use strict'

const { FuelFlowSim } = require('./sim')

const LPH_TO_M3S = 1 / 3600 / 1000 // Signal K fuel.rate is in m3/s
const SCAN_EVERY_TICKS = 5 // look for new engines every 5 s

module.exports = function (app) {
  const plugin = {
    id: 'signalk-fuel-flow-sim',
    name: 'Fuel Flow Simulator',
    description: 'Simulates realistic gasoline fuel flow and transmits it like a Lowrance/Navico Fuel Flow Sensor (PGN 127489, fuel rate only)'
  }

  let timer = null
  let unsubscribes = []

  plugin.schema = {
    type: 'object',
    properties: {
      autoDetect: {
        type: 'boolean',
        title: 'Auto-detect engines',
        description: 'Simulate fuel flow for every engine that publishes propulsion.<id>.revolutions (for example SKsim p0 and p1), ' +
          'following its RPM. Each engine gets its own PGN 127489 instance. The single engine below is only used while no engine is detected.',
        default: true
      },
      instanceOverrides: {
        type: 'array',
        title: 'Auto-detect: NMEA 2000 instance per engine (optional)',
        description: 'By default an id ending in a number uses that number (p0 = 0, p1 = 1, port = next free instance).',
        default: [],
        items: {
          type: 'object',
          properties: {
            engineId: { type: 'string', title: 'Signal K engine id (e.g. p0)' },
            instance: { type: 'number', title: 'NMEA 2000 engine instance' }
          }
        }
      },
      engineId: { type: 'string', title: 'Single engine: Signal K engine id (propulsion.<id>)', default: '0' },
      instance: { type: 'number', title: 'Single engine: NMEA 2000 engine instance (0 = single/port engine)', default: 0 },
      mode: {
        type: 'string',
        title: 'Single engine: mode',
        enum: ['auto', 'followRpm', 'manual'],
        enumNames: ['Auto scenario (off, idle, no-wake, plane, cruise, WOT, ...)', 'Follow an RPM path', 'Fixed RPM'],
        default: 'auto'
      },
      rpmPath: { type: 'string', title: 'Single engine: RPM path for "Follow RPM" mode (Hz, Signal K units)', default: 'propulsion.0.revolutions' },
      manualRpm: { type: 'number', title: 'Single engine: RPM for "Fixed RPM" mode', default: 3500 },
      rpmTimeout: {
        type: 'number',
        title: 'RPM timeout (s)',
        description: 'How long to keep using the last RPM when updates stop (0 = keep it as long as the engine state is not "stopped"). SKsim only sends while its web page is open, and browsers slow down background tabs.',
        default: 0
      },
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
      publishRpm: { type: 'boolean', title: 'Single engine: also publish simulated RPM to Signal K (auto/fixed modes)', default: false },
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
    const detected = new Map() // engineId -> engine
    let single = null
    let ticks = 0

    // An RPM source that we can read both from the stream and from the data tree,
    // so a missed stream subscription can't leave the engine "stopped".
    function rpmSource (path) {
      const src = { path, rpm: null, time: 0, lastTs: null }
      unsubscribes.push(
        app.streambundle.getSelfStream(path).onValue(hz => {
          if (typeof hz === 'number') {
            src.rpm = hz * 60
            src.time = Date.now()
          }
        })
      )
      // propulsion.<id>.state ("started"/"stopped"), when the RPM path has one
      const m = /^(propulsion\.[^.]+)\.revolutions$/.exec(path)
      const statePath = m ? `${m[1]}.state` : null
      src.read = function () {
        const node = app.getSelfPath(path)
        if (node && typeof node.value === 'number' && node.timestamp !== src.lastTs) {
          src.lastTs = node.timestamp
          src.rpm = node.value * 60
          src.time = Date.now()
        }
        const state = statePath && app.getSelfPath(statePath)
        if (state && state.value === 'stopped') return 0
        // Some sources (e.g. SKsim, which runs in a browser tab) send in bursts or
        // stop sending while the engine is still "started", so the last RPM is held
        // until rpmTimeout passes (0 = forever, like the Data Browser shows it).
        if (o.rpmTimeout > 0 && Date.now() - src.time > o.rpmTimeout * 1000) return null
        return src.rpm
      }
      return src
    }

    function makeEngine (id, instance, mode, rpmPath) {
      return {
        id,
        instance,
        mode,
        label: null,
        sim: new FuelFlowSim(Object.assign({}, o, { mode })),
        rpmSrc: mode === 'followRpm' ? rpmSource(rpmPath) : null
      }
    }

    function nextInstance (id) {
      const used = new Set([...detected.values()].map(e => e.instance))
      const ov = (o.instanceOverrides || []).find(x => x && String(x.engineId) === id && typeof x.instance === 'number')
      if (ov) return ov.instance
      const m = /(\d+)$/.exec(id)
      if (m && !used.has(Number(m[1]))) return Number(m[1])
      let i = 0
      while (used.has(i)) i++
      return i
    }

    function scan () {
      const prop = app.getSelfPath('propulsion')
      if (!prop || typeof prop !== 'object') return
      for (const id of Object.keys(prop).sort()) {
        const eng = prop[id]
        const rev = eng && eng.revolutions
        if (!rev || typeof rev.value !== 'number') continue
        // Skip RPM we publish ourselves (single engine with "publish RPM")
        if (String(rev.$source || '').startsWith(plugin.id)) continue
        if (!detected.has(id)) {
          const e = makeEngine(id, nextInstance(id), 'followRpm', `propulsion.${id}.revolutions`)
          detected.set(id, e)
          app.debug(`detected engine ${id}, NMEA 2000 instance ${e.instance}`)
        }
        const label = eng.label && eng.label.value
        if (typeof label === 'string') detected.get(id).label = label
      }
    }

    function stepEngine (e) {
      const rpmIn = e.rpmSrc ? e.rpmSrc.read() : null
      const dt = o.timeScale / 10
      let r
      for (let i = 0; i < 10; i++) r = e.sim.step(dt, rpmIn)

      const base = `propulsion.${e.id}`
      const values = [{ path: `${base}.fuel.rate`, value: r.lph * LPH_TO_M3S }]
      if (o.publishRpm && e.mode !== 'followRpm') {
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
            instance: e.instance,
            Instance: e.instance,
            fuelRate: r.lph,
            'Fuel Rate': r.lph
          }
        })
      }

      const phase = e.mode === 'followRpm' ? (rpmIn == null ? 'no RPM' : 'following RPM') : r.phase
      return `${e.label || e.id} [${e.instance}] ${phase}: ${Math.round(r.rpm)} rpm, ${r.lph.toFixed(1)} L/h`
    }

    if (o.autoDetect) scan()

    timer = setInterval(() => {
      try {
        if (o.autoDetect && ++ticks % SCAN_EVERY_TICKS === 0) scan()

        let engines
        if (detected.size > 0) {
          engines = [...detected.values()]
          single = null // detected engines replace the single engine
        } else {
          if (!single) single = makeEngine(String(o.engineId), o.instance, o.mode, o.rpmPath)
          engines = [single]
        }
        const status = engines.map(stepEngine).join(' | ')
        app.setPluginStatus(detected.size > 0 || !o.autoDetect ? status : `${status} (no engines detected)`)
      } catch (e) {
        app.setPluginError(e.message)
      }
    }, 1000) // 127489 is a 1 Hz PGN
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
