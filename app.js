// The BC-1 is a USB audio input plus a MIDI input. It never reports anything back,
// so "playing" here means "sound is arriving", not something the player told us.

const IS_BC1 = /\bBC-1\b|2367:9d24/i;
const CONTROL_CHANGE = { previous: 26, play: 23, stop: 24, next: 25 };
const KEY_NAMES = { previous: 'Previous', play: 'Play', stop: 'Pause', next: 'Next' };

const SPIN_UP_LIMIT = 25_000; // discs take about 8 s to start
const SILENCE_LIMIT = 15_000; // longer than the gap between tracks
const STOP_TAIL = 1_500;      // sound still arriving just after Stop
const SILENT = 1e-5;

// Browsers assume inputs are voice microphones. All of that has to be off for music.
const MUSIC = {
  echoCancellation: false,
  noiseSuppression: false,
  autoGainControl: false,
  channelCount: { ideal: 2 },
  sampleRate: { ideal: 44100 },
};

const $ = (id) => document.getElementById(id);
const ui = {
  status: $('status'), detail: $('detail'), connect: $('connect'), controls: $('controls'),
  volume: $('volume'), volumeValue: $('volume-value'), keys: $('keys'), clear: $('clear'),
  trace: $('trace'), arm: $('arm'),
  commands: [...document.querySelectorAll('[data-command]')],
};

let connected = false;  // the person has pressed Connect, or had already granted access
let problem = null;     // 'mic-blocked' | 'audio-busy' | null
let midiBlocked = false;
let midi = null;
let output = null;
let stream = null;
let play = 'idle';      // 'idle' | 'starting' | 'playing' | 'no-sound'
let askedAt = 0;
let soundAt = 0;
let ignoreSoundUntil = 0;
let lastKey = null;

// The disc plays through a media element rather than Web Audio, because the BC-1 and the
// computer's output run on separate clocks. The element corrects for the drift; Web Audio
// drops in a few milliseconds of silence. Web Audio only measures the level here.

const speaker = new Audio();
let speakerBlocked = false;
let audio = null;

async function startSpeaker() {
  if (!stream) return;
  try {
    await speaker.play();
    speakerBlocked = false;
  } catch (error) {
    if (error.name === 'NotAllowedError') speakerBlocked = true; // needs a click first
  }
}

function createAudio() {
  const context = new AudioContext({ latencyHint: 'playback' });
  const analyser = new AnalyserNode(context, { fftSize: 2048 });
  context.onstatechange = render;
  return { context, analyser, source: null, samples: new Float32Array(2048) };
}

function level() {
  if (!audio?.source) return 0;
  audio.analyser.getFloatTimeDomainData(audio.samples);
  let sum = 0;
  for (const v of audio.samples) sum += v * v;
  return Math.sqrt(sum / audio.samples.length);
}

function closeStream() {
  audio?.source?.disconnect();
  if (audio) audio.source = null;
  speaker.srcObject = null;
  stream?.getTracks().forEach((track) => { track.onended = null; track.stop(); });
  stream = null;
  play = 'idle';
}

// Finding the BC-1. This runs again whenever a device comes or goes, which is how
// the page follows a KVM switch.

async function findInput() {
  let inputs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput');
  if (!inputs.some((d) => d.label)) {
    // Device names are hidden until an input has been allowed once.
    const unlock = await navigator.mediaDevices.getUserMedia({ audio: MUSIC });
    unlock.getTracks().forEach((track) => track.stop());
    inputs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput');
  }
  return inputs.find((d) => IS_BC1.test(d.label) && d.deviceId !== 'default' && d.deviceId !== 'communications');
}

let retries = 0;

async function updateAudio() {
  try {
    const input = await findInput();
    const track = stream?.getAudioTracks()[0];
    if (input && track?.readyState === 'live' && track.getSettings().deviceId === input.deviceId) return;
    closeStream();
    if (input) {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { ...MUSIC, deviceId: { exact: input.deviceId } } });
      stream.getAudioTracks()[0].onended = refresh;
      audio.source = new MediaStreamAudioSourceNode(audio.context, { mediaStream: stream });
      audio.source.connect(audio.analyser);
      speaker.srcObject = stream;
      await startSpeaker();
    }
    problem = null;
    retries = 0;
  } catch (error) {
    closeStream();
    if (error.name === 'NotAllowedError') {
      problem = 'mic-blocked';
    } else if (error.name === 'NotFoundError' || error.name === 'OverconstrainedError') {
      problem = null; // nothing plugged in yet
    } else if (retries++ < 5) {
      setTimeout(refresh, 1000); // often busy for a moment right after it is plugged in
    } else {
      problem = 'audio-busy';
    }
  }
}

async function updateMidi() {
  const found = midi && [...midi.outputs.values()].find((port) => port.state === 'connected' && IS_BC1.test(port.name));
  if (!found) { output = null; return; }
  if (found === output && output.connection === 'open') return;
  try {
    output = await found.open();
  } catch {
    output = null; // another program has it
  }
}

let refreshing = null;
let refreshAgain = false;

function refresh() {
  if (refreshing) { refreshAgain = true; return refreshing; }
  refreshing = (async () => {
    do {
      refreshAgain = false;
      await updateAudio();
      await updateMidi();
    } while (refreshAgain);
  })().finally(() => { refreshing = null; updateMediaSession(); render(); });
  return refreshing;
}

async function connect() {
  connected = true;
  audio ??= createAudio();
  audio.context.resume();
  navigator.mediaDevices.ondevicechange = refresh;
  render();
  await refresh();
  if (!midi && problem !== 'mic-blocked') {
    try {
      midi = await navigator.requestMIDIAccess();
      midiBlocked = false;
      midi.onstatechange = (event) => { if (IS_BC1.test(event.port.name)) refresh(); };
    } catch {
      midiBlocked = true;
    }
    await refresh();
  }
}

// Controls

function send(command) {
  if (!output) return;
  try {
    output.send([0xb0, CONTROL_CHANGE[command], 127]);
  } catch {
    refresh();
    return;
  }
  const now = performance.now();
  if (command === 'play' && play !== 'playing') {
    play = 'starting';
    askedAt = now;
  } else if (command === 'stop') {
    play = 'idle';
    ignoreSoundUntil = now + STOP_TAIL;
  }
  updateMediaSession();
  render();
}

// Media keys. Chrome only hands them to a page that is playing a media file of at least
// 5 seconds, and live input does not count, so an inaudible loop plays next to the disc.

const keeper = new Audio(inaudibleLoop());
keeper.loop = true;

function inaudibleLoop() {
  const rate = 8000, frames = rate * 10;
  const view = new DataView(new ArrayBuffer(44 + frames * 2));
  const text = (at, value) => [...value].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
  text(0, 'RIFF'); view.setUint32(4, 36 + frames * 2, true); text(8, 'WAVEfmt ');
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  text(36, 'data'); view.setUint32(40, frames * 2, true);
  for (let i = 0; i < frames; i += 1) view.setInt16(44 + i * 2, i % 2, true);
  return URL.createObjectURL(new Blob([view], { type: 'audio/wav' }));
}

function updateMediaSession() {
  const active = play === 'starting' || play === 'playing';
  if (active) keeper.play().catch(() => {});
  else keeper.pause();
  navigator.mediaSession.playbackState = active ? 'playing' : 'paused';
}

function setUpMediaKeys() {
  navigator.mediaSession.metadata = new MediaMetadata({ title: 'CD', artist: 'BC-1' });
  const actions = { previoustrack: 'previous', play: 'play', pause: 'stop', stop: 'stop', nexttrack: 'next' };
  for (const [action, command] of Object.entries(actions)) {
    navigator.mediaSession.setActionHandler(action, () => {
      lastKey = command;
      send(command);
      render();
    });
  }
}

// Disc trace. One turn is a minute, so a full 80-minute disc fills the data area.

const SLOT = 250; // ms
const TURNS = 80;
const SLOTS_PER_TURN = 60_000 / SLOT;
const still = matchMedia('(prefers-reduced-motion: reduce)');

const trace = {
  levels: [],
  startedAt: 0,
  drawing: ui.trace.getContext('2d'),

  clear() {
    this.levels = [];
    this.startedAt = 0;
    this.redraw();
  },

  add(rms, now) {
    if (!this.startedAt) this.startedAt = now - this.levels.length * SLOT;
    const loudness = rms > SILENT ? Math.max(0.12, Math.min(1, 1 + (20 * Math.log10(rms)) / 48)) : 0;
    const due = Math.floor((now - this.startedAt) / SLOT);
    while (this.levels.length < due) {
      if (this.levels.length >= TURNS * SLOTS_PER_TURN) { this.clear(); return; }
      this.levels.push(loudness);
      this.draw(this.levels.length - 1);
    }
  },

  pause() { this.startedAt = 0; },

  radius(slot) {
    const outer = ui.trace.width / 2;
    return outer * (0.417 + 0.55 * (slot / SLOTS_PER_TURN / TURNS));
  },

  draw(slot) {
    const loudness = this.levels[slot];
    if (!loudness) return;
    const { drawing } = this, centre = ui.trace.width / 2;
    const angle = (slot / SLOTS_PER_TURN) * 2 * Math.PI - Math.PI / 2;
    const pitch = (centre * 0.55) / TURNS;
    drawing.beginPath();
    drawing.arc(centre, centre, this.radius(slot), angle, angle + (2 * Math.PI) / SLOTS_PER_TURN + 0.002);
    drawing.lineWidth = Math.max(1, pitch * 0.95 * loudness);
    drawing.strokeStyle = `rgb(29 47 142 / ${0.3 + 0.7 * loudness})`;
    drawing.stroke();
  },

  redraw() {
    const size = Math.round(ui.trace.clientWidth * Math.max(2, devicePixelRatio));
    ui.trace.width = ui.trace.height = size; // also clears it
    this.levels.forEach((_, slot) => this.draw(slot));
    this.turn();
  },

  // The disc turns under a pickup that only moves outward, as in a real player.
  turn(now = performance.now()) {
    const slot = this.startedAt ? (now - this.startedAt) / SLOT : this.levels.length;
    const degrees = (slot / SLOTS_PER_TURN) * 360;
    const top = 50 - 50 * (this.radius(slot) / (ui.trace.width / 2 || 1));
    ui.trace.style.transform = still.matches ? '' : `rotate(${-degrees}deg)`;
    ui.arm.style.transform = still.matches ? `rotate(${degrees}deg)` : '';
    ui.arm.firstElementChild.style.top = `${top}%`;
  },
};

// Watching the sound

function tick() {
  const now = performance.now();
  const rms = level();
  const before = play;
  if (rms > SILENT && now > ignoreSoundUntil) {
    soundAt = now;
    play = 'playing';
  } else if (play === 'starting' && now - askedAt > SPIN_UP_LIMIT) {
    play = 'no-sound';
  } else if (play === 'playing' && now - soundAt > SILENCE_LIMIT) {
    play = 'idle';
  }
  if (play === 'playing') trace.add(rms, now);
  else trace.pause();
  if (play !== before) updateMediaSession();
  if (play !== before || play === 'playing') render();
}

function animate(now) {
  if (play === 'playing') trace.turn(now);
  requestAnimationFrame(animate);
}

// What the page says

function elapsed() {
  const seconds = Math.floor((trace.levels.length * SLOT) / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

function message() {
  if (!supported) return ['This browser can’t run the BC-1', 'Open this page in Chrome or Edge on a computer.'];
  if (!connected) return ['Play CDs through this computer', 'Your browser will ask to use your microphone and MIDI devices. The BC-1 counts as both, so allow them.'];
  if (problem === 'mic-blocked') return ['Microphone access is blocked', 'The BC-1’s sound arrives as a microphone. Allow the microphone in this site’s settings, next to the address, then reload.'];
  if (problem === 'audio-busy') return ['Another app is using the BC-1', 'Close any app that is recording from it, then unplug it and plug it back in.'];
  if (!stream) return ['Waiting for the BC-1', 'Plug it in, or switch your KVM to this computer. It connects by itself.'];
  if (speakerBlocked || audio.context.state !== 'running') return ['Click to turn on sound', 'Your browser waits for a click on the page before it plays anything.'];
  if (play === 'starting') return ['Starting the disc', 'This takes about 10 seconds.'];
  if (play === 'no-sound') return ['No sound from the disc', 'Check that the BC-1 is on and has a disc in it, then press Play again.'];
  if (play === 'playing') return ['Playing', `${elapsed()} played. One turn of the disc is a minute.`];
  if (trace.levels.length) return ['Stopped', 'Press Play to carry on, or put in another disc.'];
  return ['Ready', 'Put in a disc and press Play.'];
}

function setText(element, text) {
  if (element.textContent !== text) element.textContent = text;
}

function render() {
  const [status, detail] = message();
  setText(ui.status, status);
  setText(ui.detail, detail);
  ui.connect.hidden = !supported || connected;
  ui.controls.hidden = !supported || !connected;
  for (const button of ui.commands) button.disabled = !output;
  ui.clear.hidden = play !== 'idle' || !trace.levels.length;
  document.body.classList.toggle('is-playing', play === 'playing');

  let keys = lastKey
    ? `Media keys work. The last one was ${KEY_NAMES[lastKey]}.`
    : 'Your keyboard’s media keys should work too. None pressed yet.';
  if (midiBlocked) keys = 'The buttons are off because MIDI is blocked. Allow MIDI devices in this site’s settings, then reload.';
  else if (stream && midi && !output) keys = 'The buttons are off because another app is using the BC-1’s MIDI connection.';
  setText(ui.keys, keys);
}

// Start

const supported = Boolean(navigator.requestMIDIAccess && navigator.mediaDevices?.getUserMedia && window.AudioContext && navigator.mediaSession);

function setVolume(percent) {
  ui.volume.value = percent;
  ui.volume.style.setProperty('--fill', `${percent}%`);
  ui.volumeValue.textContent = `${percent}%`;
  speaker.volume = (percent / 100) ** 2; // closer to how loudness is heard
}

ui.volume.addEventListener('input', () => {
  setVolume(ui.volume.value);
  try { localStorage.setItem('volume', ui.volume.value); } catch { /* private window */ }
});

ui.connect.addEventListener('click', connect);
ui.clear.addEventListener('click', () => { trace.clear(); render(); ui.commands[1].focus(); });
for (const button of ui.commands) button.addEventListener('click', () => send(button.dataset.command));
for (const type of ['pointerdown', 'keydown']) {
  addEventListener(type, () => {
    if (!audio || (!speakerBlocked && audio.context.state === 'running')) return;
    Promise.all([audio.context.resume(), startSpeaker()]).then(() => { updateMediaSession(); render(); });
  });
}

let saved = null;
try { saved = localStorage.getItem('volume'); } catch { /* private window */ }
setVolume(saved ?? 60);

new ResizeObserver(() => trace.redraw()).observe(ui.trace);
render();

if (supported) {
  setUpMediaKeys();
  setInterval(tick, SLOT);
  requestAnimationFrame(animate);
  const granted = await Promise.all(['microphone', 'midi'].map((name) =>
    navigator.permissions.query({ name }).then((p) => p.state === 'granted', () => false)));
  if (granted.every(Boolean)) connect();
}
