'use strict'

// Pure simulation core: no Signal K dependencies, so it can be tested on its own.
// Models a gasoline outboard/sterndrive: RPM follows a throttle scenario with
// inertia, fuel flow follows RPM along a propeller-law curve, with acceleration
// enrichment, decel fuel cut, choke on cold start, sensor smoothing and noise.

const SCENARIO = [
  { name: 'engine off', dur: [15, 30], target: 'off' },
  { name: 'cold start / fast idle', dur: [40, 70], target: 'idle', choke: 1.3 },
  { name: 'idle', dur: [30, 60], target: 'idle' },
  { name: 'no-wake', dur: [60, 120], target: [0.28, 0.35] },
  { name: 'getting on plane', dur: [6, 10], target: [0.85, 0.95] },
  { name: 'cruise', dur: [180, 360], target: [0.62, 0.72], wander: 0.03 },
  { name: 'wide open throttle', dur: [20, 45], target: [0.97, 1.0] },
  { name: 'cruise', dur: [120, 240], target: [0.58, 0.70], wander: 0.03 },
  { name: 'slowing down', dur: [30, 60], target: [0.30, 0.36] },
  { name: 'idle', dur: [30, 60], target: 'idle' }
]

const rand = (a, b) => a + Math.random() * (b - a)
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v))
function gauss () {
  let u = 0
  while (u === 0) u = Math.random()
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * Math.random())
}

class FuelFlowSim {
  constructor (opts) {
    this.o = Object.assign({
      mode: 'auto', // auto | followRpm | manual
      idleRpm: 750,
      maxRpm: 5800,
      idleLph: 2.5,
      wotLph: 57,
      curveExponent: 1.7,
      manualRpm: 3500,
      noisePercent: 2
    }, opts)
    this.rpm = 0
    this.prevRpm = 0
    this.lph = 0 // smoothed "true" flow, before sensor noise
    this.segIdx = 0
    this.segLeft = 0
    this.target = 0
    this.choke = 1
    this.phase = ''
    this._enterSegment(0)
  }

  _enterSegment (i) {
    const s = SCENARIO[i]
    this.segIdx = i
    this.segLeft = rand(s.dur[0], s.dur[1])
    this.choke = s.choke || 1
    this.wander = s.wander || 0
    this.phase = s.name
    if (s.target === 'off') this.target = 0
    else if (s.target === 'idle') this.target = this.o.idleRpm * (s.choke ? 1.25 : 1) // fast idle when cold
    else this.target = rand(s.target[0], s.target[1]) * this.o.maxRpm
  }

  // dt in seconds. externalRpm only used in followRpm mode (null = no data).
  step (dt, externalRpm) {
    const o = this.o
    let target
    if (o.mode === 'followRpm') {
      target = externalRpm == null ? 0 : externalRpm
    } else if (o.mode === 'manual') {
      target = o.manualRpm
      this.phase = 'manual'
    } else {
      this.segLeft -= dt
      if (this.segLeft <= 0) this._enterSegment((this.segIdx + 1) % SCENARIO.length)
      if (this.wander && this.target > 0) {
        // slow random walk around the cruise setting (waves, trim, hand on throttle)
        this.target += gauss() * this.wander * o.maxRpm * Math.sqrt(dt) * 0.1
        this.target = clamp(this.target, o.idleRpm, o.maxRpm)
      }
      target = this.target
    }

    // RPM dynamics (in followRpm mode the external RPM already has inertia)
    this.prevRpm = this.rpm
    if (o.mode === 'followRpm') {
      this.rpm = target
    } else {
      const tau = target === 0 ? 0.6 : (target > this.rpm ? 1.5 : 2.5)
      this.rpm += (target - this.rpm) * (1 - Math.exp(-dt / tau))
    }
    const dRpm = (this.rpm - this.prevRpm) / dt

    // Steady-state fuel curve
    let flow = 0
    if (this.rpm > o.idleRpm * 0.5) {
      const frac = clamp((this.rpm - o.idleRpm) / (o.maxRpm - o.idleRpm), 0, 1)
      flow = o.idleLph + (o.wotLph - o.idleLph) * Math.pow(frac, o.curveExponent)
      flow *= this.choke
      // acceleration enrichment / deceleration fuel cut
      const a = dRpm / o.maxRpm
      if (a > 0) flow += o.wotLph * 0.25 * clamp(a / 0.3, 0, 1)
      else if (a < -0.05) flow *= clamp(1 + a * 2, 0.4, 1)
    }

    // Sensor/fuel-line smoothing
    this.lph += (flow - this.lph) * (1 - Math.exp(-dt / 1.0))
    if (flow === 0 && this.lph < 0.05) this.lph = 0

    // Sensor reading: proportional noise plus extra jitter at low flow (pulse sensor)
    let reading = 0
    if (this.lph > 0) {
      const sigma = this.lph * o.noisePercent / 100 + 0.08
      reading = Math.max(0, this.lph + gauss() * sigma)
    }
    reading = Math.round(reading * 10) / 10 // PGN 127489 resolution is 0.1 L/h

    return { rpm: this.rpm, lph: reading, phase: this.phase }
  }
}

module.exports = { FuelFlowSim, SCENARIO }
