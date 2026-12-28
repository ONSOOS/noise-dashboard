// Noise Dashboard - audio engine (AudioWorklet).
// The same playback rules as the Noise Generator on the PC (noise_player.Engine): loop or a number of
// repeats, start delay, automatic stop, burst, interval (OFF first, every ON from the beginning),
// S-shaped fades, crossfade when another button takes over, level changes without clicks.

const BURST_RAMP_S = 0.005;
const STOP_FADE_S = 0.02;
const SWITCH_FADE_S = 0.05;
const FAST_S = 0.125;

const clip01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

class Voice {
  constructor(id, sound, b, levelDb, fs) {
    this.id = id;
    this.data = sound.data; // Float32Array, interleaved, at volume 0 dB
    this.ch = sound.channels;
    this.len = Math.max(1, Math.floor(this.data.length / this.ch));
    this.fs = fs;
    this.position = 0;
    this.gain = this.target = Math.pow(10, levelDb / 20);
    this.delay = Math.floor(b.delay_s * fs);
    this.fade = Math.max(1, Math.floor((b.fade_ms / 1000) * fs));
    this.fadeIn = this.fade;
    this.env = b.measurement ? 1 : 0;
    this.stopping = false;
    this.done = false;
    this.end = null;
    this.fadeFrom = null;
    if (b.one_shot && b.repeats) this.end = b.repeats * this.len;
    if (b.duration_s) {
      const timed = Math.floor(b.duration_s * fs);
      if (this.end === null || timed < this.end) {
        this.end = timed;
        this.fadeFrom = Math.max(0, timed - this.fade);
      }
    }
    this.burstOn = Math.floor(b.burst_on_s * fs);
    this.burstTotal = Math.floor((b.burst_on_s + b.burst_off_s) * fs);
    this.on = this.off = 0;
    if (b.interval_on_s && b.interval_off_s) {
      this.on = Math.max(1, Math.round(b.interval_on_s * fs));
      this.off = Math.max(1, Math.round(b.interval_off_s * fs));
      this.onEnd = this.on;
      if (b.one_shot && b.repeats) this.onEnd = Math.min(this.on, b.repeats * this.len);
      this.cut = (this.onEnd === this.on && this.on % this.len !== 0) || !b.measurement;
      const shortest = Math.floor(BURST_RAMP_S * fs);
      this.onFade = Math.max(1, Math.min(Math.floor(this.on / 2), Math.max(this.fade, shortest)));
      this.onFadeIn = b.measurement ? 1 : this.onFade;
      this.env = 1;
      this.delay = 0;
      this.end = null;
      this.fadeFrom = null;
      this.burstTotal = 0;
    }
  }

  endSmoothly(shortestS) {
    if (!this.stopping) {
      this.fade = Math.max(this.fade, Math.floor(shortestS * this.fs));
      this.stopping = true;
    }
  }

  intervalState() {
    if (!this.on) return null;
    const cycleLen = this.on + this.off;
    const cycle = Math.floor(this.position / cycleLen);
    const phase = this.position % cycleLen;
    const on = phase >= this.off;
    return { on, left: ((on ? cycleLen : this.off) - phase) / this.fs, cycle: cycle + 1 };
  }

  render(L, R, frames) {
    const start = Math.min(this.delay, frames);
    if (this.stopping && this.delay > 0) this.done = true;
    if (this.done || start === frames) {
      this.delay -= start;
      return;
    }
    this.delay = 0;
    let n = frames - start;
    if (this.end !== null) n = Math.max(0, Math.min(n, this.end - this.position));
    const target = this.stopping ? 0 : 1;
    const fade = target ? this.fadeIn : this.fade;
    const env0 = this.env;
    const ramp = Math.max(1, Math.floor(BURST_RAMP_S * this.fs));
    const { data, ch, len } = this;
    for (let i = 0; i < n; i++) {
      const env = target ? Math.min(1, env0 + (i + 1) / fade) : Math.max(0, env0 - (i + 1) / fade);
      const g = n > 1 ? this.gain + ((this.target - this.gain) * i) / (n - 1) : this.target;
      let shape = env * env * (3 - 2 * env) * g;
      const index = this.position + i;
      let at = index;
      if (this.fadeFrom !== null) shape *= clip01((this.end - index) / Math.max(1, this.end - this.fadeFrom));
      if (this.burstTotal) {
        const phase = index % this.burstTotal;
        shape *= clip01(Math.min((phase + 1) / ramp, (this.burstOn - phase) / ramp));
      }
      if (this.on) {
        const k = (index % (this.on + this.off)) - this.off; // Within ON from 0, negative during OFF
        let gate = Math.min((k + 1) / this.onFadeIn, 1);
        if (this.cut) gate = Math.min(gate, (this.on - k) / this.onFade);
        shape *= k >= 0 && k < this.onEnd ? clip01(gate) : 0;
        at = k;
      }
      if (shape === 0) continue;
      const j = ((at % len) + len) % len;
      if (ch === 1) {
        const v = data[j] * shape;
        L[start + i] += v;
        R[start + i] += v;
      } else {
        L[start + i] += data[2 * j] * shape;
        R[start + i] += data[2 * j + 1] * shape;
      }
    }
    this.position += n;
    if (n) this.env = target ? Math.min(1, env0 + n / fade) : Math.max(0, env0 - n / fade);
    this.gain = this.target;
    if ((this.end !== null && this.position >= this.end) || (this.stopping && this.env <= 0)) this.done = true;
  }
}

class DashboardEngine extends AudioWorkletProcessor {
  constructor() {
    super();
    this.sounds = new Map();
    this.voices = [];
    this.meanSquare = 0;
    this.blocks = 0;
    this.port.onmessage = (e) => this.message(e.data);
  }

  message(m) {
    if (m.type === "sound") {
      this.sounds.set(m.key, { data: m.data, channels: m.channels });
    } else if (m.type === "clear") {
      this.voices = [];
      this.sounds.clear();
    } else if (m.type === "play") {
      const sound = this.sounds.get(m.sound);
      if (!sound) return;
      for (const old of this.voices) old.endSmoothly(SWITCH_FADE_S);
      const v = new Voice(m.id, sound, m.button, m.level, sampleRate);
      if (this.voices.some((o) => !o.done)) v.fadeIn = Math.max(v.fadeIn, Math.floor(SWITCH_FADE_S * sampleRate));
      this.voices.push(v);
    } else if (m.type === "stop") {
      for (const v of this.voices) v.endSmoothly(STOP_FADE_S);
    } else if (m.type === "level") {
      for (const v of this.voices) if (v.id === m.id && !v.stopping) v.target = Math.pow(10, m.level / 20);
    }
  }

  process(_inputs, outputs) {
    const out = outputs[0];
    const L = out[0];
    const R = out[1] || out[0];
    const frames = L.length;
    for (const v of this.voices) v.render(L, R, frames);
    let sum = 0;
    for (let i = 0; i < frames; i++) {
      L[i] = L[i] > 1 ? 1 : L[i] < -1 ? -1 : L[i];
      if (R !== L) R[i] = R[i] > 1 ? 1 : R[i] < -1 ? -1 : R[i];
      sum += L[i] * L[i];
    }
    const keep = Math.exp(-frames / (FAST_S * sampleRate));
    this.meanSquare = keep * this.meanSquare + (1 - keep) * (sum / frames);
    this.voices = this.voices.filter((v) => !v.done);
    if (++this.blocks % 12 === 0) {
      const current = this.voices.filter((v) => !v.stopping).pop();
      this.port.postMessage({
        type: "state",
        playing: current ? current.id : null,
        starting: current ? current.delay / sampleRate : 0,
        seconds: current ? current.position / sampleRate : 0,
        interval: current ? current.intervalState() : null,
        fastDb: 10 * Math.log10(Math.max(this.meanSquare, 1e-12)),
      });
    }
    return true;
  }
}

registerProcessor("dashboard-engine", DashboardEngine);
