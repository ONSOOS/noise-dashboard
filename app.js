// Noise Dashboard - plays dashboards exported by the Noise Generator ("Export for Tablet", .ngweb).
// The dashboards are kept on this device (IndexedDB); nothing is sent anywhere.
"use strict";

const VERSION = "1.1";
const LEVEL_MIN = -60, LEVEL_MAX = 0, VOLUME_MIN = -40, VOLUME_MAX = 20;
const PLAYING = "#c42f30";
const $ = (id) => document.getElementById(id);

// ---------------------------------------------------------------- Storage on this device

const db = {
  handle: null,
  open() {
    if (this.handle) return Promise.resolve(this.handle);
    return new Promise((resolve, reject) => {
      const request = indexedDB.open("noise-dashboard", 1);
      request.onupgradeneeded = () => request.result.createObjectStore("dashboards", { keyPath: "id" });
      request.onsuccess = () => resolve((this.handle = request.result));
      request.onerror = () => reject(request.error);
    });
  },
  async run(mode, action) {
    const handle = await this.open();
    return new Promise((resolve, reject) => {
      const tx = handle.transaction("dashboards", mode);
      const request = action(tx.objectStore("dashboards"));
      tx.oncomplete = () => resolve(request && request.result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  },
  all() { return this.run("readonly", (s) => s.getAll()); },
  get(id) { return this.run("readonly", (s) => s.get(id)); },
  put(record) { return this.run("readwrite", (s) => s.put(record)); },
  remove(id) { return this.run("readwrite", (s) => s.delete(id)); },
};

// ---------------------------------------------------------------- Reading the export file (zip, stored)

function unzip(buffer) {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("This is not a dashboard file (.ngweb).");
  const count = view.getUint16(eocd + 10, true);
  let p = view.getUint32(eocd + 16, true);
  const files = new Map();
  const decoder = new TextDecoder("utf-8");
  for (let k = 0; k < count; k++) {
    if (view.getUint32(p, true) !== 0x02014b50) throw new Error("The dashboard file is damaged.");
    const method = view.getUint16(p + 10, true);
    const size = view.getUint32(p + 20, true);
    const nameLength = view.getUint16(p + 28, true);
    const extraLength = view.getUint16(p + 30, true);
    const commentLength = view.getUint16(p + 32, true);
    const local = view.getUint32(p + 42, true);
    const name = decoder.decode(bytes.subarray(p + 46, p + 46 + nameLength));
    if (method !== 0) throw new Error("Compressed files are not supported: export the dashboard again.");
    const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
    files.set(name, bytes.subarray(start, start + size));
    p += 46 + nameLength + extraLength + commentLength;
  }
  return files;
}

function readDashboard(buffer) {
  const files = unzip(buffer);
  const json = files.get("dashboard.json");
  if (!json) throw new Error("This is not a dashboard file (no dashboard.json).");
  const data = JSON.parse(new TextDecoder("utf-8").decode(json));
  if (data.format !== 1) throw new Error("This dashboard file needs a newer version of the app.");
  return { data, files };
}

// ---------------------------------------------------------------- Audio

const audio = {
  context: null,
  node: null,
  loaded: null, // id of the dashboard whose sounds the engine has
  state: { playing: null, seconds: 0, starting: 0, interval: null, fastDb: -120 },
  async start() {
    if (!this.context) {
      if (navigator.audioSession) {
        try { navigator.audioSession.type = "playback"; } catch (e) { /* older Safari */ }
      }
      const Context = window.AudioContext || window.webkitAudioContext;
      this.context = new Context({ latencyHint: "playback" });
      await this.context.audioWorklet.addModule("engine-worklet.js");
      this.node = new AudioWorkletNode(this.context, "dashboard-engine", { numberOfInputs: 0, outputChannelCount: [2] });
      this.node.connect(this.context.destination);
      this.node.port.onmessage = (e) => { if (e.data.type === "state") { this.state = e.data; board.showState(); } };
    }
    if (this.context.state !== "running") await this.context.resume();
  },
  async load(id, data, files) {
    if (this.loaded === id) return;
    this.node.port.postMessage({ type: "clear" });
    const rate = this.context.sampleRate;
    for (const [name, info] of Object.entries(data.sounds)) {
      const raw = files.get(info.file);
      const pcm = new Int16Array(raw.slice().buffer);
      let samples = new Float32Array(pcm.length);
      for (let i = 0; i < pcm.length; i++) samples[i] = pcm[i] / 32767;
      if (info.fs !== rate) samples = await resample(samples, info.channels, info.fs, rate);
      this.node.port.postMessage({ type: "sound", key: name, data: samples, channels: info.channels }, [samples.buffer]);
    }
    this.loaded = id;
  },
  play(id, button, level) { this.node.port.postMessage({ type: "play", id, sound: button.sound, button, level }); },
  level(id, level) { if (this.node) this.node.port.postMessage({ type: "level", id, level }); },
  stop() { if (this.node) this.node.port.postMessage({ type: "stop" }); },
};

async function resample(samples, channels, from, to) {
  const frames = samples.length / channels;
  const buffer = new AudioBuffer({ length: frames, numberOfChannels: channels, sampleRate: from });
  for (let c = 0; c < channels; c++) {
    const channel = buffer.getChannelData(c);
    for (let i = 0; i < frames; i++) channel[i] = samples[i * channels + c];
  }
  const offline = new OfflineAudioContext(channels, Math.round((frames * to) / from), to);
  const source = offline.createBufferSource();
  source.buffer = buffer;
  source.connect(offline.destination);
  source.start();
  const out = await offline.startRendering();
  const result = new Float32Array(out.length * channels);
  for (let c = 0; c < channels; c++) {
    const channel = out.getChannelData(c);
    for (let i = 0; i < out.length; i++) result[i * channels + c] = channel[i];
  }
  return result;
}

// Keep the screen on while a sound plays (the audio may stop when the device locks)
const wake = {
  lock: null,
  async on() {
    if (!("wakeLock" in navigator) || this.lock) return;
    try { this.lock = await navigator.wakeLock.request("screen"); this.lock.onrelease = () => { this.lock = null; }; }
    catch (e) { this.lock = null; }
  },
  off() { if (this.lock) { this.lock.release(); this.lock = null; } },
};

// ---------------------------------------------------------------- Library

function busy(text) {
  $("overlay-text").textContent = text || "";
  $("overlay").classList.toggle("hidden", !text);
}

function say(text, error) {
  $("library-message").textContent = text || "";
  $("library-message").classList.toggle("error", !!error);
}

async function showLibrary() {
  $("board").classList.add("hidden");
  $("library").classList.remove("hidden");
  const list = $("list");
  list.textContent = "";
  let records = [];
  try { records = await db.all(); } catch (e) { say("This browser does not allow storing data here: " + e, true); }
  records.sort((a, b) => a.name.localeCompare(b.name));
  for (const r of records) {
    const item = document.createElement("li");
    item.className = "card";
    item.innerHTML = `<div class="card-main"><div class="card-name"></div><div class="card-info"></div></div>
      <button class="delete">Delete</button>`;
    item.querySelector(".card-name").textContent = r.name;
    item.querySelector(".card-info").textContent =
      `${r.buttons} buttons  ·  ${(r.bytes.byteLength / 1e6).toFixed(1)} MB  ·  imported ${r.imported.slice(0, 10)}`;
    item.addEventListener("click", () => openBoard(r.id));
    item.querySelector(".delete").addEventListener("click", async (e) => {
      e.stopPropagation();
      if (confirm(`Delete "${r.name}" from this device?`)) { await db.remove(r.id); showLibrary(); }
    });
    list.appendChild(item);
  }
  showStorage();
}

async function showStorage() {
  if (!navigator.storage || !navigator.storage.estimate) return;
  const { usage, quota } = await navigator.storage.estimate();
  const persisted = navigator.storage.persisted ? await navigator.storage.persisted() : false;
  $("storage").textContent = `Stored: ${(usage / 1e6).toFixed(0)} MB of ${(quota / 1e9).toFixed(1)} GB` +
    (persisted ? " (kept)" : "");
}

async function importFile(file) {
  if (!file) return;
  busy(`Reading ${file.name}...`);
  try {
    const buffer = await file.arrayBuffer();
    const { data } = readDashboard(buffer);
    const records = await db.all();
    let name = data.name || file.name.replace(/\.[^.]+$/, "");
    const same = records.find((r) => r.name === name);
    let id = same ? same.id : `d${Date.now()}`;
    if (same && !confirm(`"${name}" is already on this device. Replace it?`)) {
      name = `${name} (${new Date().toLocaleDateString()})`;
      id = `d${Date.now()}`;
    }
    await db.put({ id, name, imported: new Date().toISOString(), buttons: data.buttons.length, bytes: buffer,
                   volume: data.volume_db, trims: {} });
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist();
    if (audio.loaded === id) audio.loaded = null;
    say(`Imported: ${name}`);
  } catch (e) {
    say(e.message || String(e), true);
  } finally {
    busy("");
    $("file").value = "";
    showLibrary();
  }
}

// ---------------------------------------------------------------- Dashboard

const board = {
  record: null, data: null, buttons: new Map(), images: [], tiles: [], selected: null, playing: null,

  level(b) {
    const trim = this.record.trims[b.id] || 0;
    return Math.max(LEVEL_MIN + VOLUME_MIN, Math.min(LEVEL_MAX, b.level_db + trim + this.record.volume));
  },

  save() { db.put(this.record).catch(() => {}); },

  build() {
    const { data } = this;
    $("board-name").textContent = data.name;
    for (const url of this.images) URL.revokeObjectURL(url);
    this.images = [];
    const grid = $("grid");
    grid.textContent = "";
    grid.style.gridTemplateColumns = `repeat(${data.cols}, 1fr)`;
    grid.style.gridTemplateRows = `repeat(${data.rows}, 1fr)`;
    this.tiles = data.slots.map((id) => {
      const tile = document.createElement("div");
      const b = id ? this.buttons.get(id) : null;
      tile.className = "tile" + (b ? "" : " empty");
      if (b) {
        tile.innerHTML = '<div class="tile-title"></div><div class="tile-info"></div><div class="tile-state"></div>';
        tile.querySelector(".tile-title").textContent = [b.title, b.title2].filter(Boolean).join("\n");
        const style = b.style;
        tile.style.fontFamily = `"${style.font}", var(--font)`;
        tile.querySelector(".tile-title").style.fontWeight = style.bold ? "800" : "500";
        if (style.image && this.files.get(style.image)) {
          const type = style.image.endsWith(".png") ? "image/png" : "image/jpeg";
          const url = URL.createObjectURL(new Blob([this.files.get(style.image)], { type }));
          this.images.push(url);
          tile.dataset.image = url;
          tile.classList.add("picture");
          const dark = luminance(style.play_text) > 0.45;
          tile.style.setProperty("--outline", outline(dark ? "#000" : "#fff"));
        }
        tile.addEventListener("click", () => this.toggle(b));
      }
      grid.appendChild(tile);
      return { tile, b };
    });
    if (this.observer) this.observer.disconnect();
    this.observer = new ResizeObserver(() => this.fitTitles());
    this.observer.observe(grid);
    this.paint();
  },

  fitTitles() {
    for (const { tile, b } of this.tiles) {
      if (!b) continue;
      const title = tile.querySelector(".tile-title");
      const lines = [b.title, b.title2].filter(Boolean);
      const longest = Math.max(...lines.map((s) => [...s].reduce((n, c) => n + (c.charCodeAt(0) > 0x2e80 ? 2 : 1), 0)), 4);
      const w = tile.clientWidth - 16, h = tile.clientHeight - 44;
      const size = Math.max(10, Math.min(40, (w / longest) * 1.7, h / (lines.length * 1.3)));
      title.style.fontSize = `${size}px`;
      tile.querySelector(".tile-info").style.display = tile.clientHeight < 110 || tile.clientWidth < 150 ? "none" : "";
    }
  },

  async toggle(b) {
    this.selected = b.id;
    try {
      await audio.start();
      await audio.load(this.record.id, this.data, this.files);
    } catch (e) {
      alert("Audio could not be started: " + (e.message || e));
      return;
    }
    if (this.playing === b.id) {
      audio.stop();
      this.playing = null;
      wake.off();
    } else {
      audio.play(b.id, b, this.level(b));
      this.playing = b.id;
      wake.on();
    }
    this.paint();
  },

  stop() { audio.stop(); this.playing = null; wake.off(); this.paint(); },

  changeVolume(step) {
    const r = this.record;
    r.volume = step === null ? this.data.volume_db : Math.max(VOLUME_MIN, Math.min(VOLUME_MAX, r.volume + step));
    if (this.playing) audio.level(this.playing, this.level(this.buttons.get(this.playing)));
    this.save();
    this.paint();
  },

  changeTrim(step) {
    const b = this.buttons.get(this.selected);
    if (!b) return;
    const r = this.record;
    let trim = (r.trims[b.id] || 0) + step;
    trim = Math.max(LEVEL_MIN - b.level_db, Math.min(LEVEL_MAX - b.level_db, trim));
    if (trim) r.trims[b.id] = trim; else delete r.trims[b.id];
    if (this.playing === b.id) audio.level(b.id, this.level(b));
    this.save();
    this.paint();
  },

  resetLevels() {
    if (!confirm("Back to the levels of the exported dashboard (volume and every button)?")) return;
    this.record.trims = {};
    this.changeVolume(null);
  },

  paint() {
    for (const { tile, b } of this.tiles) {
      if (!b) continue;
      const on = this.playing === b.id;
      const style = b.style;
      tile.style.backgroundColor = on ? PLAYING : style.play_back;
      tile.style.backgroundImage = !on && tile.dataset.image ? `url("${tile.dataset.image}")` : "none";
      tile.style.color = on ? "#fff" : style.play_text;
      tile.classList.toggle("playing", on);
      tile.classList.toggle("selected", this.selected === b.id);
      const trim = this.record.trims[b.id] ? " *" : "";
      tile.querySelector(".tile-info").textContent = `${b.playback} / ${this.level(b)} dB${trim}`;
      tile.querySelector(".tile-state").textContent = on ? "■ STOP" : "▶ PLAY";
    }
    const r = this.record;
    const volume = $("volume-value");
    volume.textContent = `${r.volume > 0 ? "+" : ""}${r.volume} dB`;
    volume.classList.toggle("changed", r.volume !== this.data.volume_db);
    $("volume-note").textContent = r.volume !== this.data.volume_db ? "changed" : "";
    const b = this.buttons.get(this.selected);
    $("trim-name").textContent = b ? [b.title, b.title2].filter(Boolean).join(" ") : "Tap a button";
    const trim = b ? r.trims[b.id] || 0 : 0;
    $("trim-value").textContent = b ? `${b.level_db + trim} dB` : "";
    $("trim-value").classList.toggle("changed", !!trim);
    $("trim-note").textContent = trim ? "changed" : "";
    $("trim-down").disabled = $("trim-up").disabled = !b;
    $("reset-levels").disabled = !Object.keys(r.trims).length && r.volume === this.data.volume_db;
    this.showState();
  },

  showState() {
    if (!this.record) return;
    const s = audio.state;
    if (this.playing && s.playing === null && audio.context && this.playingSince &&
        performance.now() - this.playingSince > 400) {
      this.playing = null; // Ended by itself (repeats or automatic stop)
      wake.off();
      this.paint();
      return;
    }
    const on = !!this.playing;
    if (on && !this.playingSince) this.playingSince = performance.now();
    if (!on) this.playingSince = 0;
    $("banner").classList.toggle("on", on);
    $("stop").disabled = !on;
    const b = this.buttons.get(this.playing);
    $("banner-title").textContent = b ? [b.title, b.title2].filter(Boolean).join("  ") : "No sound";
    let state = "STOPPED";
    if (on && s.playing === this.playing) {
      if (s.interval) state = `${s.interval.on ? "ON" : "OFF"}   ${s.interval.left.toFixed(1)} s left   (cycle ${s.interval.cycle})`;
      else if (s.starting > 0) state = `STARTS IN ${s.starting.toFixed(1)} s`;
      else state = `NOW PLAYING   ${s.seconds.toFixed(1)} s`;
    } else if (on) {
      state = "STARTING...";
    }
    $("banner-state").textContent = state;
    const fill = on ? Math.max(0, Math.min(100, ((s.fastDb + 60) / 60) * 100)) : 0;
    $("meter-fill").style.width = `${fill}%`;
  },
};

function luminance(color) {
  const c = document.createElement("canvas").getContext("2d");
  c.fillStyle = color;
  const hex = c.fillStyle.replace("#", "");
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(hex.substr(i, 2), 16) / 255);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function outline(c) {
  return `1px 1px 0 ${c}, -1px 1px 0 ${c}, 1px -1px 0 ${c}, -1px -1px 0 ${c}, 0 0 4px ${c}`;
}

async function openBoard(id) {
  busy("Opening...");
  try {
    const record = await db.get(id);
    const { data, files } = readDashboard(record.bytes);
    if (board.playing) board.stop();
    board.record = record;
    board.data = data;
    board.files = files;
    board.buttons = new Map(data.buttons.map((b) => [b.id, b]));
    board.selected = null;
    board.playing = null;
    if (typeof record.volume !== "number") record.volume = data.volume_db;
    record.trims = record.trims || {};
    $("library").classList.add("hidden");
    $("board").classList.remove("hidden");
    board.build();
    history.pushState({ board: id }, "");
  } catch (e) {
    say(e.message || String(e), true);
  } finally {
    busy("");
  }
}

function hold(button, action) {
  // Press and hold to repeat
  let timer = null;
  const stop = () => { clearTimeout(timer); clearInterval(timer); timer = null; };
  button.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    action();
    timer = setTimeout(() => { timer = setInterval(action, 90); }, 400);
  });
  for (const type of ["pointerup", "pointerleave", "pointercancel"]) button.addEventListener(type, stop);
}

// ---------------------------------------------------------------- Start

$("version").textContent = `v${VERSION}`;
// iPad / iPhone in a Safari tab (not the app on the home screen): the home screen app has other storage
const standalone = window.matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
const apple = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
$("install-hint").classList.toggle("hidden", standalone || !apple);
$("file").addEventListener("change", (e) => importFile(e.target.files[0]));
$("back").addEventListener("click", () => { board.stop(); board.record = null; showLibrary(); });
$("stop").addEventListener("click", () => board.stop());
$("reset-levels").addEventListener("click", () => board.resetLevels());
hold($("volume-down"), () => board.changeVolume(-1));
hold($("volume-up"), () => board.changeVolume(1));
hold($("trim-down"), () => board.changeTrim(-1));
hold($("trim-up"), () => board.changeTrim(1));
window.addEventListener("popstate", () => { if (board.record) { board.stop(); board.record = null; showLibrary(); } });
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") {
    if (audio.context && audio.context.state !== "running") audio.context.resume();
    if (board.playing) wake.on();
  }
});
if ("serviceWorker" in navigator && location.protocol !== "file:") {
  navigator.serviceWorker.register("sw.js").catch(() => {});
}
showLibrary();
