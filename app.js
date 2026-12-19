// The BC-1 is a USB audio input plus a MIDI input. It never says what it is doing, so
// "playing" here means "sound is arriving", and the track is worked out in follow.js.

import { Follower } from './follow.js';
import { findAlbums, loadAlbum } from './albums.js';

const IS_BC1 = /\bBC-1\b|2367:9d24/i;
const ON_WINDOWS = /Windows/.test(navigator.userAgent);

// Control changes on channel 1. Only the first four are in teenage engineering's guide.
// Play also pauses a disc that is already playing.
const CONTROL = { play: 23, stop: 24, next: 25, previous: 26, speed: 28, saveCue: [52, 53, 54], playCue: [55, 56, 57] };
const NORMAL_SPEED = 64;
const PRESS_SPACING = 30; // ms between skips sent in a row
const KEY_NAMES = { previous: 'Previous', play: 'Play', pause: 'Pause', stop: 'Stop', next: 'Next' };
const SEARCH_HINT = 'The BC-1 doesn’t say which disc is in it. Search for the album to see its tracks.';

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
  lcd: $('lcd'), lcdTrack: $('lcd-track'), lcdTime: $('lcd-time'), lcdTotal: $('lcd-total'), vu: [...document.querySelectorAll('#vu i')],
  previous: $('previous'), play: $('play'), playIcon: $('play-icon'), playLabel: $('play-label'), stop: $('stop'), next: $('next'),
  volume: $('volume'), volumeValue: $('volume-value'),
  speed: $('speed'), speedValue: $('speed-value'), speedReset: $('speed-reset'),
  cues: [...document.querySelectorAll('.cue')], saveCue: $('save-cue'), cueNote: $('cue-note'),
  search: $('search'), query: $('query'), searchNote: $('search-note'), results: $('results'),
  album: $('album'), cover: $('cover'), albumTitle: $('album-title'), albumArtist: $('album-artist'),
  trackNote: $('track-note'), pick: $('pick'), change: $('change'), tracks: $('tracks'),
  keys: $('keys'), newDisc: $('new-disc'), trace: $('trace'), arm: $('arm'),
};

let connected = false;  // the person has pressed Connect, or had already granted access
let problem = null;     // 'mic-blocked' | 'audio-busy' | null
let midiBlocked = false;
let midi = null;
let output = null;
let stream = null;
let play = 'idle';      // 'idle' | 'starting' | 'playing' | 'paused' | 'no-sound'
let askedAt = 0;
let soundAt = 0;
let ignoreSoundUntil = 0;
let lastKey = null;
let awaySince = 0;      // when a playing BC-1 was unplugged, to catch up when it returns

let album = null;
let follower = null;
let picking = false;    // the next click in the track list says which track is playing
let saving = false;     // the next click on a cue replaces it
let cueNote = '';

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
  if (play === 'playing') awaySince = performance.now();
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

function send(control, value = 127, at = 0) {
  if (!output) return false;
  try {
    output.send([0xb0, control, value], at);
    return true;
  } catch {
    refresh();
    return false;
  }
}

const isActive = () => play === 'playing' || play === 'starting';

function changed() {
  updateMediaSession();
  render();
}

function startDisc() {
  if (isActive() || !send(CONTROL.play)) return;
  play = play === 'paused' ? 'playing' : 'starting';
  askedAt = soundAt = performance.now();
  changed();
}

function pauseDisc() {
  const now = performance.now();
  // Play only pauses while the disc is turning. With no sound to go by, Stop is the safe choice.
  if (play !== 'playing' || now - soundAt > 3000) { stopDisc(); return; }
  if (!send(CONTROL.play)) return;
  play = 'paused';
  ignoreSoundUntil = now + 500;
  changed();
}

function stopDisc() {
  if (!send(CONTROL.stop)) return;
  play = 'idle';
  ignoreSoundUntil = performance.now() + STOP_TAIL;
  changed();
}

function skip(direction) {
  if (!send(CONTROL[direction])) return;
  follower?.[direction]();
  changed();
}

// Going back never passes track 1, so counting from there always lands on the right track.
function playTrack(index) {
  if (!output) return;
  const wasPlaying = play === 'playing';
  if (!wasPlaying && !send(CONTROL.stop)) return;
  const presses = [...Array(album.tracks.length + 5).fill(CONTROL.previous), ...Array(index).fill(CONTROL.next)];
  let at = performance.now() + (wasPlaying ? 0 : 200);
  for (const press of presses) { send(press, 127, at); at += PRESS_SPACING; }
  if (!wasPlaying) {
    send(CONTROL.play, 127, at + 200);
    play = 'starting';
    askedAt = performance.now();
  }
  follower.begin(index, wasPlaying ? (at - performance.now()) / 1000 : 0);
  changed();
}

const COMMANDS = {
  toggle: () => (isActive() ? pauseDisc() : startDisc()),
  play: startDisc,
  pause: pauseDisc,
  stop: stopDisc,
  next: () => skip('next'),
  previous: () => skip('previous'),
};

// The BC-1 rounds its speed to whole percents, away from 100.
function speedPercent() {
  const value = Number(ui.speed.value);
  return value < NORMAL_SPEED ? Math.floor(50 + (50 * value) / 64) : Math.ceil(100 + (50 * (value - 64)) / 63);
}

function setSpeed(value) {
  ui.speed.value = value;
  const percent = speedPercent();
  ui.speed.style.setProperty('--fill', `${(value / 127) * 100}%`);
  ui.speed.setAttribute('aria-valuetext', `${percent}%`);
  ui.speedValue.textContent = `${percent}%`;
}

function useCue(i) {
  if (saving) {
    if (!send(CONTROL.saveCue[i])) return;
    saving = false;
    cueNote = `Saved cue ${i + 1}.`;
    if (album) {
      album.cues[i] = follower.index === null || follower.at === null ? null : { index: follower.index, at: follower.at };
      rememberAlbum();
    }
  } else {
    if (!send(CONTROL.playCue[i])) return;
    cueNote = '';
    const spot = album?.cues[i];
    if (spot) follower.set(spot.index, spot.at);
    else if (album) { follower.lost(); picking = true; }
  }
  changed();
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
  if (isActive()) keeper.play().catch(() => {});
  else keeper.pause();
  navigator.mediaSession.playbackState = isActive() ? 'playing' : 'paused';
  updateMetadata();
}

let shown = '';

function updateMetadata() {
  const track = currentTrack();
  const details = track
    ? { title: track.title, artist: track.artist, album: album.title, artwork: album.cover ? [{ src: album.cover, type: 'image/jpeg' }] : [] }
    : { title: album?.title ?? 'CD', artist: album?.artist ?? 'BC-1' };
  const key = JSON.stringify(details);
  if (key === shown) return;
  shown = key;
  navigator.mediaSession.metadata = new MediaMetadata(details);
}

function setUpMediaKeys() {
  const actions = { previoustrack: 'previous', play: 'play', pause: 'pause', stop: 'stop', nexttrack: 'next' };
  for (const [action, command] of Object.entries(actions)) {
    navigator.mediaSession.setActionHandler(action, () => {
      lastKey = command;
      COMMANDS[command]();
      render();
    });
  }
}

// Album

const currentTrack = () => (follower && follower.index !== null ? album.tracks[follower.index] : null);

function rememberAlbum() {
  try {
    if (album) localStorage.setItem('album', JSON.stringify(album));
    else localStorage.removeItem('album');
  } catch { /* private window */ }
}

function setAlbum(next) {
  album = next && { cues: [null, null, null], ...next };
  follower = album && new Follower(album.tracks.map((track) => track.seconds));
  picking = Boolean(album) && play === 'playing';
  rememberAlbum();

  ui.search.hidden = Boolean(album);
  ui.album.hidden = !album;
  ui.results.replaceChildren();
  ui.searchNote.textContent = album ? '' : SEARCH_HINT;
  ui.cover.hidden = !album?.cover;
  if (album?.cover) ui.cover.src = album.cover;
  else ui.cover.removeAttribute('src');
  ui.albumTitle.textContent = album?.title ?? '';
  ui.albumArtist.textContent = album?.artist ?? '';
  ui.tracks.replaceChildren(...(album?.tracks ?? []).map((track, i) => {
    const button = makeButton([i + 1, track.title, track.seconds ? clock(track.seconds) : ''], 'span', () => {
      if (picking) {
        picking = false;
        follower.set(i);
        changed();
      } else {
        playTrack(i);
      }
    });
    const item = document.createElement('li');
    item.append(button);
    return item;
  }));
  changed();
}

function makeButton(texts, tag, onclick) {
  const button = document.createElement('button');
  button.type = 'button';
  button.append(...texts.map((text) => Object.assign(document.createElement(tag), { textContent: text })));
  button.onclick = onclick;
  return button;
}

let searching = null;

async function lookUp(note, work) {
  searching?.abort();
  const { signal } = (searching = new AbortController());
  ui.searchNote.textContent = note;
  try {
    return await work(signal);
  } catch {
    if (!signal.aborted) ui.searchNote.textContent = 'Couldn’t reach MusicBrainz. Try again in a moment.';
    return null;
  }
}

async function search(event) {
  event.preventDefault();
  const text = ui.query.value.trim();
  if (!text) return;
  ui.results.replaceChildren();
  const discs = await lookUp('Searching…', (signal) => findAlbums(text, signal));
  if (!discs) return;
  ui.searchNote.textContent = discs.length
    ? 'Pick the one with the same number of tracks as your disc.'
    : 'No CDs found. Try the album title and the artist.';
  ui.results.replaceChildren(...discs.map((disc) => {
    const facts = [disc.artist, disc.year, disc.discs > 1 && `disc ${disc.disc}`, `${disc.count} tracks`].filter(Boolean).join(', ');
    const button = makeButton([disc.title], 'span', async () => {
      const found = await lookUp('Getting the track list…', (signal) => loadAlbum(disc, signal));
      if (found) setAlbum(found);
    });
    button.append(Object.assign(document.createElement('small'), { textContent: facts }));
    const item = document.createElement('li');
    item.append(button);
    return item;
  }));
}

// Disc trace. One turn is a minute, so a full 80-minute disc fills the data area.

const SLOT = 250; // ms of music for each step of the trace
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
    drawing.strokeStyle = `rgb(22 22 22 / ${0.25 + 0.75 * loudness})`;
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

// Level LEDs under the readout. Each one is 4 dB, and the first lights at -48 dB.

const meter = {
  lit: -1,
  show(rms) {
    const db = rms > SILENT ? 20 * Math.log10(rms) : -Infinity;
    const count = Math.max(0, Math.min(ui.vu.length, Math.ceil((db + 48) / 4)));
    if (count === this.lit) return;
    this.lit = count;
    ui.vu.forEach((led, i) => led.classList.toggle('on', i < count));
  },
};

// Watching the sound

let tickedAt = performance.now();

function tick() {
  const now = performance.now();
  const seconds = (now - tickedAt) / 1000;
  tickedAt = now;
  const rms = level();
  const before = play;
  const trackBefore = follower?.index;
  if (rms > SILENT && now > ignoreSoundUntil) {
    soundAt = now;
    play = 'playing';
    if (awaySince) {
      if (follower) { follower.advance(((now - awaySince) / 1000) * (speedPercent() / 100)); follower.sure = false; }
      awaySince = 0;
    }
  } else if (play === 'starting' && now - askedAt > SPIN_UP_LIMIT) {
    play = 'no-sound';
  } else if (play === 'playing' && now - soundAt > SILENCE_LIMIT) {
    play = 'idle';
    if (follower && follower.index === follower.last) follower.lost(); // the disc has ended
  }
  meter.show(play === 'playing' ? rms : 0);
  if (play === 'playing') {
    trace.add(rms, now);
    follower?.tick(seconds, rms, speedPercent() / 100);
    if (follower && follower.index === null && before !== 'playing') picking = true;
  } else {
    trace.pause();
  }
  if (play !== before || follower?.index !== trackBefore) updateMediaSession();
  if (play !== before || play === 'playing') render();
}

function animate(now) {
  if (play === 'playing') trace.turn(now);
  requestAnimationFrame(animate);
}

// What the page says

function clock(seconds) {
  const whole = Math.floor(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
}

// The readout under the disc: track number, time into it, and its length.
function readout() {
  const live = play === 'playing' || play === 'paused';
  const track = currentTrack();
  const number = track ? String(follower.index + 1).padStart(2, '0') : '--';
  if (!live) return { number, time: '--:--', total: '', idle: true };
  if (!track) return { number, time: clock((trace.levels.length * SLOT) / 1000), total: 'played', idle: false };
  if (follower.at === null) return { number, time: '--:--', total: '', idle: false };
  return { number, time: clock(follower.at), total: track.seconds ? `of ${clock(track.seconds)}` : '', idle: false };
}

function message() {
  if (!supported) return ['This browser can’t run the BC-1', 'The page needs MIDI, which Safari and Firefox don’t have. Open it in Chrome or Edge on a computer.'];
  if (!connected) return ['Play CDs from the BC-1 through this computer', 'The disc plays through your normal output, mixed with everything else. The browser will ask to use your microphone and MIDI devices. The BC-1 counts as both, so allow them.'];
  if (problem === 'mic-blocked') return ['Microphone access is blocked', 'The BC-1’s sound arrives as a microphone. Allow the microphone in the site settings next to the address, then reload.'];
  if (problem === 'audio-busy') return ['Another app is using the BC-1', 'Close any app that is recording from it, then unplug the BC-1 and plug it back in.'];
  // Windows can keep the BC-1's sound disabled, which hides it from the browser, while MIDI works.
  if (!stream && output && ON_WINDOWS) return ['The BC-1’s sound is disabled in Windows', 'The buttons work, but Windows has the sound disabled. Press Windows+R and run mmsys.cpl. On the Recording tab, right-click the list and tick Show Disabled Devices. Then right-click CD Player (BC-1) and choose Enable. The page connects by itself.'];
  if (!stream && output) return ['Can’t find the BC-1’s sound', 'The buttons work, but the computer isn’t offering the sound. Unplug the BC-1 and plug it back in.'];
  if (!stream) return ['Waiting for the BC-1', 'Plug it in, or switch your KVM to this computer. It connects by itself.'];
  if (speakerBlocked || audio.context.state !== 'running') return ['Click the page to turn on sound', 'The browser doesn’t play anything until the page has been clicked once.'];
  if (play === 'starting') return ['Starting the disc', 'This takes about ten seconds.'];
  if (play === 'no-sound') return ['No sound from the disc', 'Check that the BC-1 is on and has a disc in it, then press Play again.'];
  const track = currentTrack();
  const from = track && (track.artist === album.artist ? `${album.artist}, ${album.title}` : `${track.artist}, ${album.title}`);
  if (play === 'playing') return track ? [track.title, from] : ['Playing', album ? 'Working out which track this is.' : 'Search for the album below to see track names.'];
  if (play === 'paused') return ['Paused', track ? `Press Play to carry on with ${track.title}.` : 'Press Play to carry on.'];
  if (trace.levels.length) return ['Stopped', track ? `Press Play to carry on with ${track.title}.` : 'Press Play to carry on, or press New disc for another disc.'];
  return ['Ready', 'Put in a disc and press Play.'];
}

function setText(element, text) {
  if (element.textContent !== text) element.textContent = text;
}

function render() {
  const [status, detail] = message();
  const face = readout();
  setText(ui.status, status);
  ui.status.classList.toggle('long', status.length > 26);
  setText(ui.detail, detail);
  setText(ui.lcdTrack, face.number);
  setText(ui.lcdTime, face.time);
  setText(ui.lcdTotal, face.total);
  ui.lcd.classList.toggle('is-idle', face.idle);
  ui.connect.hidden = !supported || connected;
  ui.controls.hidden = !supported || !connected;
  document.body.classList.toggle('is-playing', play === 'playing');

  setText(ui.playLabel, isActive() ? 'Pause' : 'Play');
  ui.playIcon.setAttribute('d', isActive() ? 'M5 4h5v16H5zM14 4h5v16h-5z' : 'M6 4l15 8-15 8z');
  for (const control of [ui.previous, ui.play, ui.stop, ui.next, ui.speed, ui.speedReset, ...ui.cues]) control.disabled = !output;

  if (play !== 'playing' || !output) saving = false;
  ui.saveCue.disabled = play !== 'playing' || !output;
  setText(ui.saveCue, saving ? 'Cancel' : 'Set a cue');
  ui.saveCue.parentElement.classList.toggle('is-saving', saving);
  ui.cues.forEach((button, i) => button.setAttribute('aria-label', saving ? `Set cue ${i + 1} here` : `Jump to cue ${i + 1}`));
  setText(ui.cueNote, saving ? 'Press 1, 2 or 3. It replaces the cue saved there.' : cueNote);

  if (album) {
    const { index, sure } = follower;
    [...ui.tracks.children].forEach((item, i) => {
      const button = item.firstElementChild;
      button.disabled = !output && !picking;
      if (i === index) button.setAttribute('aria-current', 'true');
      else button.removeAttribute('aria-current');
    });
    setText(ui.pick, picking ? 'Cancel' : 'Pick the playing track');
    let note = 'Click a track to play it.';
    if (picking) note = 'Click the track that’s playing now.';
    else if (!sure) note = 'The highlighted track may be wrong, because the disc skipped or was unplugged. Use Pick the playing track to correct it.';
    setText(ui.trackNote, note);
  }
  ui.newDisc.hidden = play !== 'idle' || !(trace.levels.length || album);

  let keys = lastKey
    ? `Media keys work. The last one pressed was ${KEY_NAMES[lastKey]}.`
    : 'Your keyboard’s media keys should work too. None pressed yet.';
  if (midiBlocked) keys = 'The buttons are off because MIDI is blocked. Allow MIDI devices in the site settings next to the address, then reload.';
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
ui.play.addEventListener('click', COMMANDS.toggle);
ui.stop.addEventListener('click', COMMANDS.stop);
ui.next.addEventListener('click', COMMANDS.next);
ui.previous.addEventListener('click', COMMANDS.previous);

ui.speed.addEventListener('input', () => { setSpeed(ui.speed.value); send(CONTROL.speed, Number(ui.speed.value)); });
ui.speedReset.addEventListener('click', () => { setSpeed(NORMAL_SPEED); send(CONTROL.speed, NORMAL_SPEED); });

ui.cues.forEach((button, i) => button.addEventListener('click', () => useCue(i)));
ui.saveCue.addEventListener('click', () => { saving = !saving; cueNote = ''; render(); });

ui.search.addEventListener('submit', search);
ui.pick.addEventListener('click', () => { picking = !picking; render(); });
ui.change.addEventListener('click', () => { setAlbum(null); ui.query.focus(); });
ui.cover.addEventListener('error', () => { ui.cover.hidden = true; });
ui.newDisc.addEventListener('click', () => {
  trace.clear();
  cueNote = '';
  setAlbum(null);
  ui.play.focus();
});

for (const type of ['pointerdown', 'keydown']) {
  addEventListener(type, () => {
    if (!audio || (!speakerBlocked && audio.context.state === 'running')) return;
    Promise.all([audio.context.resume(), startSpeaker()]).then(() => { updateMediaSession(); render(); });
  });
}

let saved = null;
try { saved = localStorage.getItem('volume'); } catch { /* private window */ }
setVolume(saved ?? 60);
setSpeed(NORMAL_SPEED);

new ResizeObserver(() => trace.redraw()).observe(ui.trace);
render();

if (supported) {
  setUpMediaKeys();
  try { setAlbum(JSON.parse(localStorage.getItem('album'))); } catch { /* none saved */ }
  setInterval(tick, 100);
  requestAnimationFrame(animate);
  const granted = await Promise.all(['microphone', 'midi'].map((name) =>
    navigator.permissions.query({ name }).then((p) => p.state === 'granted', () => false)));
  if (granted.every(Boolean)) connect();
}
