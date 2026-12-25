// The BC-1 is a USB audio input plus a MIDI input. It never says what it is doing, so
// "playing" here means "sound is arriving", and the track is worked out in follow.js.

import { Follower, planTrackPresses } from './follow.js?v=8';

const IS_BC1 = /\bBC-1\b|2367:9d24/i;
const ON_WINDOWS = /Windows/.test(navigator.userAgent);

// Control changes on channel 1. Only the first four are in teenage engineering's guide.
// Play also pauses a disc that is already playing.
const CONTROL = { play: 23, stop: 24, next: 25, previous: 26, speed: 28, saveCue: [52, 53, 54], playCue: [55, 56, 57] };
const NORMAL_SPEED = 64;
const PRESS_SPACING = 30; // ms between skips sent in a row
const RESULTS_SHOWN = 5;

const SPIN_UP_LIMIT = 25_000; // discs take about 8 s to start
const SILENCE_LIMIT = 15_000; // longer than the gap between tracks
const STOP_TAIL = 1_500;      // sound still arriving just after Stop
const WORKLET_TIMEOUT = 2_000;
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
  status: $('status'), detail: $('detail'), steps: $('steps'), time: $('time'), paused: $('paused'), connect: $('connect'), controls: $('controls'),
  previous: $('previous'), play: $('play'), playIcon: $('play-icon'), playLabel: $('play-label'), stop: $('stop'), next: $('next'), keysNote: $('keys-note'),
  volume: $('volume'), speed: $('speed'), speedValue: $('speed-value'), speedReset: $('speed-reset'),
  cues: [...document.querySelectorAll('.cue')], saveCue: $('save-cue'), cueNote: $('cue-note'),
  search: $('search'), query: $('query'), searchNote: $('search-note'), results: $('results'), more: $('more'),
  album: $('album'), cover: $('cover'), albumTitle: $('album-title'), albumArtist: $('album-artist'),
  trackNote: $('track-note'), pick: $('pick'), change: $('change'), tracks: $('tracks'),
  newDisc: $('new-disc'), trace: $('trace'), arm: $('arm'),
};

const TRANSPORT_CONTROLS = [ui.previous, ui.play, ui.stop, ui.next, ui.speed, ui.speedReset, ...ui.cues];

let connected = false;  // the person has pressed Connect, or had already granted access
let connecting = false; // looking for the BC-1, or waiting for the browser's questions to be answered
let asking = false;     // the browser is about to ask for access
let problem = null;     // 'mic-blocked' | 'audio-busy' | null
let midiBlocked = false;
let midiBusy = false;   // another program has the BC-1's controls
let midi = null;
let output = null;
let stream = null;
let streamGen = 0;      // incremented on every close/open to discard stale worklet messages
let play = 'idle';      // 'idle' | 'starting' | 'playing' | 'paused' | 'no-sound'
let askedAt = 0;
let soundAt = 0;
let ignoreSoundUntil = 0;
let queuedUntil = 0;    // when the last of the skips sent for a chosen track is done
let played = 0;         // seconds of sound from this disc
let awaySince = 0;      // when a playing BC-1 was unplugged, to catch up when it returns

let album = null;
let follower = null;
let picking = false;    // the next click in the track list says which track is playing
let saving = false;     // the next click on a cue replaces it
let cueNote = '';

// Lazy-loaded only when the person searches for track names; failed loads retry next time.
let albumsModule = null;
const getAlbums = () => (albumsModule ??= import('./albums.js?v=8').catch((error) => {
  albumsModule = null;
  throw error;
}));

// The disc plays through a media element rather than Web Audio, because the BC-1 and the
// computer's output run on separate clocks. The element corrects for the drift; Web Audio
// drops in a few milliseconds of silence. Web Audio only measures the level here.

const speaker = new Audio();
let speakerBlocked = false;
let audio = null;
let fallbackTimer = 0;
let spinUpTimer = 0;
let tickedAt = 0;
let unlockListener = null;
let unlocking = false;

function disarmUnlock() {
  if (!unlockListener) return;
  removeEventListener('pointerdown', unlockListener);
  removeEventListener('keydown', unlockListener);
  unlockListener = null;
}

function armUnlock() {
  if (unlockListener || !audio) return;
  if (!speakerBlocked && audio.context.state === 'running') return;
  unlockListener = () => {
    if (unlocking || !audio) return;
    if (!speakerBlocked && audio.context.state === 'running') { disarmUnlock(); return; }
    unlocking = true;
    Promise.all([audio.context.resume().catch(() => {}), startSpeaker()]).finally(() => {
      unlocking = false;
      if (!audio || (!speakerBlocked && audio.context.state === 'running')) disarmUnlock();
      updateMediaSession();
      render();
    });
  };
  addEventListener('pointerdown', unlockListener, { passive: true });
  addEventListener('keydown', unlockListener, { passive: true });
}

async function startSpeaker() {
  if (!stream) return;
  try {
    await speaker.play();
    speakerBlocked = false;
  } catch (error) {
    if (error.name === 'NotAllowedError') {
      speakerBlocked = true; // needs a click first
      armUnlock();
    }
  }
}

function createAudio() {
  const context = new AudioContext({ latencyHint: 'playback' });
  const state = { context, source: null, meter: null, sink: null, analyser: null, samples: null, meterReady: null };
  context.onstatechange = () => {
    if (stream && context.state !== 'running') armUnlock();
    render();
  };
  state.meterReady = initMeter(state);
  return state;
}

async function initMeter(state) {
  if (state.context.audioWorklet) {
    let timer = 0;
    try {
      await Promise.race([
        state.context.audioWorklet.addModule('./meter-worklet.js?v=8'),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), WORKLET_TIMEOUT); }),
      ]);
      clearTimeout(timer);
      const meter = new AudioWorkletNode(state.context, 'bc1-meter', { numberOfInputs: 1, numberOfOutputs: 1 });
      const sink = new GainNode(state.context, { gain: 0 });
      meter.connect(sink).connect(state.context.destination);
      meter.port.onmessage = ({ data }) => {
        if (!state.source || !stream || data.gen !== streamGen) return;
        onLevel(data.rms, data.seconds, performance.now());
      };
      state.meter = meter;
      state.sink = sink;
      return;
    } catch {
      clearTimeout(timer);
      // Fall back to AnalyserNode if the worklet fails or stalls.
    }
  }
  state.analyser = new AnalyserNode(state.context, { fftSize: 2048 });
  state.samples = new Float32Array(2048);
}

function syncMeterActive(reset = false) {
  if (!audio?.meter) return;
  const msg = { active: play === 'playing' || play === 'starting', gen: streamGen };
  if (reset) msg.reset = true;
  audio.meter.port.postMessage(msg);
}

function clearSpinUpTimer() {
  if (!spinUpTimer) return;
  clearTimeout(spinUpTimer);
  spinUpTimer = 0;
}

function scheduleSpinUpCheck() {
  clearSpinUpTimer();
  spinUpTimer = setTimeout(() => {
    spinUpTimer = 0;
    if (play === 'starting' && performance.now() - askedAt >= SPIN_UP_LIMIT) {
      play = 'no-sound';
      syncMeterActive();
      changed();
    }
  }, SPIN_UP_LIMIT + 50);
}

function startFallbackPolling() {
  if (fallbackTimer || !audio?.analyser) return;
  tickedAt = performance.now();
  fallbackTimer = setInterval(pollAnalyser, 100);
}

function stopFallbackPolling() {
  if (!fallbackTimer) return;
  clearInterval(fallbackTimer);
  fallbackTimer = 0;
}

function level() {
  if (!audio?.source || !audio.analyser) return 0;
  const { samples } = audio;
  audio.analyser.getFloatTimeDomainData(samples);
  let sum = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const v = samples[i];
    sum += v * v;
  }
  return Math.sqrt(sum / samples.length);
}

function pollAnalyser() {
  if (!stream || !audio?.source) return;
  const now = performance.now();
  const seconds = (now - tickedAt) / 1000;
  tickedAt = now;
  onLevel(level(), seconds, now);
}

function closeStream() {
  streamGen += 1;
  stopFallbackPolling();
  clearSpinUpTimer();
  audio?.source?.disconnect();
  if (audio) audio.source = null;
  speaker.srcObject = null;
  stream?.getTracks().forEach((track) => { track.onended = null; track.stop(); });
  stream = null;
  if (play === 'playing') awaySince = performance.now();
  play = 'idle';
  follower?.unconfirm();
  trace.pause();
  syncMeterActive(true);
  if (audio && audio.context.state === 'running') audio.context.suspend().catch(() => {});
}

async function attachMeter(myStream, myGen) {
  await audio.meterReady;
  if (stream !== myStream || streamGen !== myGen) return;
  audio.source = new MediaStreamAudioSourceNode(audio.context, { mediaStream: myStream });
  audio.source.connect(audio.meter ?? audio.analyser);
  syncMeterActive(true);
  audio.context.resume().catch(() => {});
  if (audio.context.state !== 'running') armUnlock();
  if (!audio.meter) startFallbackPolling();
}

// Finding the BC-1. This runs again whenever a device comes or goes.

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
      const myStream = stream;
      const myGen = (streamGen += 1);
      myStream.getAudioTracks()[0].onended = refreshAudio;
      // Start playback right away so sound never waits on downloading the loudness worklet.
      speaker.srcObject = myStream;
      await startSpeaker();
      attachMeter(myStream, myGen);
    }
    problem = null;
    retries = 0;
  } catch (error) {
    closeStream();
    if (error.name === 'NotAllowedError') {
      problem = 'mic-blocked';
    } else if (error.name === 'NotFoundError' || error.name === 'OverconstrainedError') {
      problem = null; // nothing plugged in yet
      retries = 0;
    } else if (retries++ < 5) {
      setTimeout(refreshAudio, 1000); // often busy for a moment right after it is plugged in
    } else {
      problem = 'audio-busy';
    }
  }
}

let midiRetries = 0;
let lastSentSpeed = null;

async function updateMidi() {
  const found = midi && [...midi.outputs.values()].find((port) => port.state === 'connected' && IS_BC1.test(port.name));
  if (!found) { output = null; lastSentSpeed = null; midiBusy = false; midiRetries = 0; return; }
  if (found === output && output.connection === 'open') return;
  try {
    output = await found.open();
    lastSentSpeed = null;
    midiBusy = false;
    midiRetries = 0;
  } catch {
    output = null;
    lastSentSpeed = null;
    if (midiRetries++ < 5) {
      setTimeout(refreshMidi, 1000);
    } else {
      midiBusy = true;
    }
  }
}

let audioRefreshing = null;
let audioRefreshAgain = false;

function refreshAudio() {
  if (audioRefreshing) { audioRefreshAgain = true; return audioRefreshing; }
  audioRefreshing = (async () => {
    do {
      audioRefreshAgain = false;
      await updateAudio();
    } while (audioRefreshAgain);
  })().finally(() => { audioRefreshing = null; updateMediaSession(); render(); });
  return audioRefreshing;
}

let midiRefreshing = null;
let midiRefreshAgain = false;

function refreshMidi() {
  if (midiRefreshing) { midiRefreshAgain = true; return midiRefreshing; }
  midiRefreshing = (async () => {
    do {
      midiRefreshAgain = false;
      await updateMidi();
    } while (midiRefreshAgain);
  })().finally(() => { midiRefreshing = null; render(); });
  return midiRefreshing;
}

function onDeviceChange() {
  refreshAudio();
  if (midi) refreshMidi();
}

async function initMidi() {
  if (midi || problem === 'mic-blocked') return;
  try {
    midi = await navigator.requestMIDIAccess();
    midiBlocked = false;
    midi.onstatechange = (event) => {
      if (!IS_BC1.test(event.port.name)) return;
      refreshMidi();
      if (!stream) refreshAudio();
    };
  } catch {
    midiBlocked = true;
  }
  await refreshMidi();
}

async function connect() {
  connected = connecting = true;
  audio ??= createAudio();
  audio.context.resume().catch(() => {});
  navigator.mediaDevices.ondevicechange = onDeviceChange;
  render();
  if (asking) {
    // First-time connect: request microphone first, then MIDI so prompts stay orderly.
    await refreshAudio();
    await initMidi();
  } else {
    // Returning visitor: audio and MIDI permissions are already granted, so connect in parallel.
    await Promise.all([refreshAudio(), initMidi()]);
  }
  connecting = asking = false;
  render();
}

// Controls

// Skips can't be taken back once sent, so anything pressed meanwhile waits its turn.
function send(control, value = 127, at = queuedUntil) {
  if (!output) return false;
  try {
    output.send([0xb0, control, value], at);
    return true;
  } catch {
    refreshMidi();
    return false;
  }
}

const isActive = () => play === 'playing' || play === 'starting';

function changed() {
  syncMeterActive();
  updateMediaSession();
  render();
}

function startDisc() {
  if (isActive() || !send(CONTROL.play)) return;
  play = play === 'paused' ? 'playing' : 'starting';
  askedAt = soundAt = performance.now();
  if (play === 'starting') scheduleSpinUpCheck();
  else trace.play();
  changed();
}

function pauseDisc() {
  const now = performance.now();
  // Play only pauses while the disc is turning. With no sound to go by, Stop is the safe choice.
  if (play !== 'playing' || now - soundAt > 3000) { stopDisc(); return; }
  if (!send(CONTROL.play)) return;
  clearSpinUpTimer();
  play = 'paused';
  follower?.unconfirm();
  trace.pause();
  ignoreSoundUntil = Math.max(now, queuedUntil) + 500;
  changed();
}

function stopDisc() {
  if (!send(CONTROL.stop, 127, 0)) return;
  if (queuedUntil > performance.now()) {
    // The queue can end with Play, so stop again after it.
    send(CONTROL.stop);
    queuedUntil += PRESS_SPACING;
  }
  clearSpinUpTimer();
  play = 'idle';
  follower?.unconfirm();
  trace.pause();
  awaySince = 0;
  ignoreSoundUntil = Math.max(performance.now(), queuedUntil) + STOP_TAIL;
  changed();
}

function skip(direction) {
  if (!send(CONTROL[direction])) return;
  follower?.[direction]();
  changed();
}

function playTrack(index) {
  if (!output) return;
  const wasPlaying = play === 'playing';
  if (!wasPlaying && !send(CONTROL.stop)) return;
  const { presses, confirmed } = planTrackPresses(follower, index, wasPlaying, CONTROL);
  let at = Math.max(performance.now(), queuedUntil) + (wasPlaying ? 0 : 200);
  for (const press of presses) { send(press, 127, at); at += PRESS_SPACING; }
  if (!wasPlaying) {
    at += 200;
    send(CONTROL.play, 127, at);
    play = 'starting';
    askedAt = performance.now();
    scheduleSpinUpCheck();
  }
  queuedUntil = at + PRESS_SPACING;
  awaySince = 0;
  follower.begin(index, wasPlaying ? (at - performance.now()) / 1000 : 0, confirmed);
  changed();
}

const COMMANDS = {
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
  const at = (value / 127) * 100, normal = (NORMAL_SPEED / 127) * 100;
  ui.speed.style.setProperty('--from', `${Math.min(at, normal)}%`);
  ui.speed.style.setProperty('--to', `${Math.max(at, normal)}%`);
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
    awaySince = 0;
    const spot = album?.cues[i];
    if (spot) follower.set(spot.index, spot.at, false);
    else if (album) { follower.lost(); picking = true; }
  }
  changed();
}

// Media keys. Chrome only hands them to a page that is playing a media file of at least
// 5 seconds, and live input does not count, so an inaudible loop plays next to the disc.

let keeper = null;

function ensureKeeper() {
  if (keeper) return keeper;
  keeper = new Audio(inaudibleLoop());
  keeper.loop = true;
  return keeper;
}

function inaudibleLoop() {
  const rate = 8000, frames = rate * 6;
  const buffer = new ArrayBuffer(44 + frames * 2);
  const view = new DataView(buffer);
  const text = (at, value) => { for (let i = 0; i < value.length; i += 1) view.setUint8(at + i, value.charCodeAt(i)); };
  text(0, 'RIFF'); view.setUint32(4, 36 + frames * 2, true); text(8, 'WAVEfmt ');
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  text(36, 'data'); view.setUint32(40, frames * 2, true);
  // Two 16-bit samples per 32-bit write: [0, 1] in little-endian PCM (inaudible, non-silent).
  new Uint32Array(buffer, 44, frames / 2).fill(0x00010000);
  return URL.createObjectURL(new Blob([buffer], { type: 'audio/wav' }));
}

function updateMediaSession() {
  if (isActive()) ensureKeeper().play().catch(() => {});
  else keeper?.pause();
  navigator.mediaSession.playbackState = isActive() ? 'playing' : 'paused';
  updateMetadata();
}

let shownTitle = null;
let shownArtist = null;
let shownAlbum = null;
let shownCover = null;

function updateMetadata() {
  const track = currentTrack();
  const title = track ? track.title : (album?.title ?? 'CD');
  const artist = track ? track.artist : (album?.artist ?? 'BC-1');
  const albumTitle = track ? album.title : '';
  const cover = track && album.cover ? album.cover : '';
  if (title === shownTitle && artist === shownArtist && albumTitle === shownAlbum && cover === shownCover) return;
  shownTitle = title;
  shownArtist = artist;
  shownAlbum = albumTitle;
  shownCover = cover;
  const details = track
    ? { title, artist, album: albumTitle, artwork: cover ? [{ src: cover, type: 'image/jpeg' }] : [] }
    : { title, artist };
  navigator.mediaSession.metadata = new MediaMetadata(details);
}

function setUpMediaKeys() {
  const actions = { previoustrack: 'previous', play: 'play', pause: 'pause', stop: 'stop', nexttrack: 'next' };
  for (const [action, command] of Object.entries(actions)) navigator.mediaSession.setActionHandler(action, COMMANDS[command]);
}

// Album

const currentTrack = () => (follower && follower.index !== null ? album.tracks[follower.index] : null);

function rememberAlbum() {
  try {
    if (album) localStorage.setItem('album', JSON.stringify(album));
    else localStorage.removeItem('album');
  } catch { /* private window */ }
}

let activeTrackBtn = null;
let tracksDisabled = null;

function setAlbum(next) {
  searching?.abort(); // a late answer must not replace this
  cueNote = '';
  album = next && { cues: [null, null, null], ...next };
  follower = album && new Follower(album.tracks.map((track) => track.seconds));
  picking = Boolean(album) && (play === 'playing' || play === 'paused');
  activeTrackBtn = null;
  tracksDisabled = null;
  rememberAlbum();

  ui.search.hidden = Boolean(album);
  ui.album.hidden = !album;
  showResults([]);
  ui.searchNote.textContent = '';
  ui.cover.hidden = !album?.cover;
  if (album?.cover) ui.cover.src = album.cover;
  else ui.cover.removeAttribute('src');
  ui.albumTitle.textContent = album?.title ?? '';
  ui.albumArtist.textContent = album?.artist ?? '';
  ui.tracks.replaceChildren(...(album?.tracks ?? []).map((track, i) => {
    return makeRow([make('span', i + 1), make('span', track.title), make('span', track.seconds ? clock(track.seconds) : '')], () => {
      if (picking) {
        picking = false;
        follower.set(i);
        changed();
      } else {
        playTrack(i);
      }
    });
  }));
  changed();
}

const make = (tag, text = '') => Object.assign(document.createElement(tag), { textContent: text });

function makeRow(parts, onclick) {
  const button = Object.assign(make('button'), { type: 'button', onclick });
  button.append(...parts);
  const item = make('li');
  item.append(button);
  return item;
}

let searching = null;

async function lookUp(work, failure) {
  searching?.abort();
  const { signal } = (searching = new AbortController());
  try {
    const found = await work(signal);
    return signal.aborted ? null : found;
  } catch {
    if (!signal.aborted) ui.searchNote.textContent = failure;
    return null;
  }
}

async function search(event) {
  event.preventDefault();
  const text = ui.query.value.trim();
  if (!text) return;
  ui.searchNote.textContent = 'Searching…';
  ui.more.hidden = true;
  ui.results.replaceChildren(...Array.from({ length: RESULTS_SHOWN }, () => Object.assign(make('li'), { className: 'placeholder' })));
  const mine = lookUp(async (signal) => (await getAlbums()).findAlbums(text, signal), 'The search didn’t work. Try again.');
  const current = searching;
  const discs = await mine;
  if (searching !== current) return; // a newer search has taken over
  showResults(discs ?? []);
  if (discs) ui.searchNote.textContent = discs.length ? 'Choose the one with as many tracks as your disc.' : 'No albums found. Check the spelling.';
}

let allResults = [];
let renderedResults = 0;

function makeResultRow(disc) {
  const name = make('span'), size = make('span'), count = make('span', `${disc.count} ${disc.count === 1 ? 'track' : 'tracks'}`);
  name.append(make('span', disc.title), make('small', disc.artist));
  size.append(count);
  if (disc.discs > 1) size.append(make('small', `Disc ${disc.disc} of ${disc.discs}`));
  return makeRow([name, size], () => chooseDisc(disc, count));
}

function showResults(discs) {
  allResults = discs;
  renderedResults = Math.min(RESULTS_SHOWN, discs.length);
  ui.results.replaceChildren(...discs.slice(0, renderedResults).map(makeResultRow));
  ui.more.hidden = renderedResults >= allResults.length;
}

function showMoreResults() {
  const start = renderedResults;
  const end = Math.min(allResults.length, start + 2 * RESULTS_SHOWN);
  if (start >= end) return;
  const rows = allResults.slice(start, end).map(makeResultRow);
  ui.results.append(...rows);
  renderedResults = end;
  rows[0].firstElementChild.focus();
  ui.more.hidden = renderedResults >= allResults.length;
}

const LOADING = 'Loading…';

async function chooseDisc(disc, count) {
  const before = count.textContent;
  if (before === LOADING) return;
  count.textContent = LOADING;
  ui.searchNote.textContent = 'Loading the tracks…';
  const found = await lookUp(async (signal) => (await getAlbums()).loadAlbum(disc, signal), 'The tracks didn’t load. Try again.');
  if (!found) { count.textContent = before; return; }
  const hadFocus = ui.search.contains(document.activeElement);
  setAlbum(found);
  if (hadFocus) ui.albumTitle.focus();
}

// Disc trace. One turn is a minute, so a full 80-minute disc fills the data area.
// Rotation runs on the compositor via WAAPI instead of a 60+ Hz rAF loop, and the
// canvas keeps a high-DPI backing store that only reallocates on DPR changes or growth.

const SLOT = 250; // ms of music for each step of the trace
const TURNS = 80;
const SLOTS_PER_TURN = 60_000 / SLOT;
const MAX_SLOTS = TURNS * SLOTS_PER_TURN;
const TURN_MS = 60_000;
const BUCKETS = 15;
const BUCKET_LOUDNESS = Array.from({ length: BUCKETS + 1 }, (_, b) => (b ? 0.12 + ((b - 1) / (BUCKETS - 1)) * 0.88 : 0));
const BUCKET_STROKE = BUCKET_LOUDNESS.map((l) => (l ? `rgb(22 22 22 / ${(0.25 + 0.75 * l).toFixed(3)})` : ''));
const STEP_ANGLE = (2 * Math.PI) / SLOTS_PER_TURN;
const ARC_STEP = STEP_ANGLE + 0.002;
const still = matchMedia('(prefers-reduced-motion: reduce)');
const pickup = ui.arm.firstElementChild;

const trace = {
  levels: new Uint8Array(MAX_SLOTS),
  count: 0,
  startedAt: 0,
  drawing: ui.trace.getContext('2d'),
  anim: null,
  animReduced: null,
  lastArmY: -1,
  backingDpr: 0,
  backingLogical: 0,

  init() {
    this.ensureBacking();
    this.syncMotion();
    this.positionArm(0);
  },

  ensureBacking(width = 0) {
    const dpr = Math.min(3, Math.max(2, devicePixelRatio || 1));
    const logical = Math.max(432, Math.round(width || ui.trace.clientWidth || 432));
    if (this.backingDpr === dpr && logical <= this.backingLogical) return;
    this.backingDpr = dpr;
    this.backingLogical = logical;
    const size = Math.round(logical * dpr);
    ui.trace.width = ui.trace.height = size;
    if (this.count) this.redrawBatched();
  },

  syncMotion() {
    const reduced = still.matches;
    if (this.anim && this.animReduced === reduced) return;
    const currentTime = this.anim ? Number(this.anim.currentTime) || 0 : this.count * SLOT;
    const wasRunning = this.anim?.playState === 'running';
    if (this.anim) {
      this.anim.cancel();
      ui.trace.style.transform = '';
      ui.arm.style.transform = '';
    }
    this.animReduced = reduced;
    const target = reduced ? ui.arm : ui.trace;
    const endDeg = reduced ? '360deg' : '-360deg';
    this.anim = target.animate(
      [{ transform: 'rotate(0deg)' }, { transform: `rotate(${endDeg})` }],
      { duration: TURN_MS, iterations: Infinity },
    );
    this.anim.currentTime = currentTime;
    if (!wasRunning) this.anim.pause();
  },

  play() {
    this.syncMotion();
    if (this.anim.playState !== 'running') {
      if (!this.startedAt) this.anim.currentTime = this.count * SLOT;
      this.anim.play();
    }
  },

  pause() {
    this.startedAt = 0;
    if (this.anim?.playState === 'running') this.anim.pause();
  },

  clear(pauseAnim = true) {
    this.count = 0;
    this.startedAt = pauseAnim ? 0 : performance.now();
    this.drawing.clearRect(0, 0, ui.trace.width, ui.trace.height);
    if (this.anim) {
      this.anim.currentTime = 0;
      if (pauseAnim) this.anim.pause();
    }
    this.positionArm(0);
  },

  add(rms, now) {
    if (!this.startedAt) this.startedAt = now - this.count * SLOT;
    const due = Math.floor((now - this.startedAt) / SLOT);
    if (due <= this.count) return;
    if (due >= MAX_SLOTS) { this.clear(false); return; }
    const loudness = rms > SILENT ? Math.max(0.12, Math.min(1, 1 + (20 * Math.log10(rms)) / 48)) : 0;
    const bucket = loudness ? 1 + Math.round(((loudness - 0.12) / 0.88) * (BUCKETS - 1)) : 0;
    while (this.count < due) {
      this.levels[this.count] = bucket;
      if (bucket) this.draw(this.count, bucket);
      this.count += 1;
    }
    this.positionArm(this.count);
  },

  radius(slot) {
    const outer = ui.trace.width / 2;
    return outer * (0.417 + 0.55 * (slot / MAX_SLOTS));
  },

  draw(slot, bucket) {
    const { drawing } = this, centre = ui.trace.width / 2;
    const angle = slot * STEP_ANGLE - Math.PI / 2;
    const pitch = (centre * 0.55) / TURNS;
    drawing.beginPath();
    drawing.arc(centre, centre, this.radius(slot), angle, angle + ARC_STEP);
    drawing.lineWidth = Math.max(1, pitch * 0.95 * BUCKET_LOUDNESS[bucket]);
    drawing.strokeStyle = BUCKET_STROKE[bucket];
    drawing.stroke();
  },

  // Batched O(BUCKETS) redraw: at most 15 canvas strokes even for a full 19,200-slot disc.
  redrawBatched() {
    const { drawing, count, levels } = this;
    const centre = ui.trace.width / 2;
    const pitch = (centre * 0.55) / TURNS;
    drawing.clearRect(0, 0, ui.trace.width, ui.trace.height);
    for (let b = 1; b <= BUCKETS; b += 1) {
      let started = false;
      for (let slot = 0; slot < count; slot += 1) {
        if (levels[slot] !== b) continue;
        if (!started) { drawing.beginPath(); started = true; }
        const r = this.radius(slot);
        const angle = slot * STEP_ANGLE - Math.PI / 2;
        drawing.moveTo(centre + r * Math.cos(angle), centre + r * Math.sin(angle));
        drawing.arc(centre, centre, r, angle, angle + ARC_STEP);
      }
      if (started) {
        drawing.lineWidth = Math.max(1, pitch * 0.95 * BUCKET_LOUDNESS[b]);
        drawing.strokeStyle = BUCKET_STROKE[b];
        drawing.stroke();
      }
    }
  },

  // Quantized compositor-only translateY (0.05 cqh ≈ 0.2 px): avoids per-frame layout.
  positionArm(slot) {
    const y = Math.round((29.15 - 27.5 * (slot / MAX_SLOTS)) * 20) / 20;
    if (y === this.lastArmY) return;
    this.lastArmY = y;
    pickup.style.transform = `translateY(${y}cqh)`;
  },
};

still.addEventListener('change', () => trace.syncMotion());
new ResizeObserver((entries) => {
  const entry = entries[0];
  const width = Math.round(entry?.contentBoxSize?.[0]?.inlineSize || entry?.contentRect?.width || 0);
  const dpr = Math.min(3, Math.max(2, devicePixelRatio || 1));
  if (dpr !== trace.backingDpr || width > trace.backingLogical) trace.ensureBacking(width);
}).observe(ui.trace);

// Watching the sound

function onLevel(rms, seconds, now) {
  const before = play;
  const trackBefore = follower?.index;
  const sureBefore = follower?.sure;
  if (rms > SILENT && now > ignoreSoundUntil) {
    soundAt = now;
    play = 'playing';
    clearSpinUpTimer();
    if (awaySince) {
      if (follower) {
        follower.advance(((now - awaySince) / 1000) * (speedPercent() / 100));
        follower.sure = false;
        follower.unconfirm();
      }
      awaySince = 0;
    }
  } else if (play === 'starting' && now - askedAt > SPIN_UP_LIMIT) {
    clearSpinUpTimer();
    play = 'no-sound';
  } else if (play === 'playing' && now - soundAt > SILENCE_LIMIT) {
    play = 'idle';
    follower?.unconfirm();
    if (follower && follower.index === follower.last) follower.lost(); // the disc has ended
  }
  if (play === 'playing') {
    if (before !== 'playing') trace.play();
    played += seconds;
    trace.add(rms, now);
    follower?.tick(seconds, rms, speedPercent() / 100);
    if (follower && follower.index === null && before !== 'playing') picking = true;
  } else if (before === 'playing') {
    trace.pause();
  }
  if (play !== before) syncMeterActive();
  if (play !== before || follower?.index !== trackBefore) updateMediaSession();
  if (play !== before || follower?.index !== trackBefore || follower?.sure !== sureBefore) render();
  else if (play === 'playing') renderTime();
}

// What the page says

function clock(seconds) {
  const whole = Math.floor(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
}

// Time into the track and its length. Without a known track, how long the disc has played.
function timer() {
  if (play !== 'playing' && play !== 'paused') return '';
  const track = currentTrack();
  if (!track) return `${clock(played)} played`;
  const at = follower.at === null ? '--:--' : clock(follower.at);
  return track.seconds ? `${at} of ${clock(track.seconds)}` : at;
}

const ALLOW_BOTH = 'Allow the microphone and MIDI devices when your browser asks. The BC-1 uses both.';

function message() {
  if (!supported) return ['This browser can’t play the BC-1', 'Open this page in Chrome or Edge on a computer.'];
  if (!connected) return ['Play CDs from the BC-1 through this computer', ALLOW_BOTH];
  if (problem === 'mic-blocked') return ['Microphone access is blocked', 'Allow the microphone in the site settings next to the address, then reload.'];
  if (problem === 'audio-busy') return ['Another app is using the BC-1', 'Close it, then unplug the BC-1 and plug it back in.'];
  if (connecting || (!stream && (audioRefreshing || retries))) return ['Connecting to the BC-1', asking ? ALLOW_BOTH : ''];
  if (soundDisabled()) return ['The BC-1’s sound is disabled in Windows', ''];
  if (!stream && output) return ['Can’t find the BC-1’s sound', 'Unplug the BC-1 and plug it back in.'];
  if (!stream) return ['Plug in the BC-1 and turn it on', ''];
  if (speakerBlocked || audio.context.state !== 'running') return ['Click anywhere to turn on the sound', ''];
  if (play === 'starting') return ['Starting the disc', ''];
  if (play === 'no-sound') return ['No sound from the disc', 'Check that the BC-1 is on and has a disc in it, then press Play again.'];
  const track = currentTrack();
  if (track && (play === 'playing' || play === 'paused')) return [track.title, track.artist === album.artist ? '' : track.artist];
  if (play === 'playing') return ['Playing', ''];
  if (play === 'paused') return ['Paused', ''];
  return [trace.count ? 'Stopped' : 'Put in a disc and press Play', ''];
}

// Windows can keep the BC-1's sound disabled, which hides it from the browser, while MIDI works.
const soundDisabled = () => ON_WINDOWS && connected && !connecting && !audioRefreshing && !problem && !retries && !stream && Boolean(output);

function setText(element, text) {
  if (element.textContent !== text) element.textContent = text;
}

function renderTime() {
  setText(ui.time, timer());
}

let lastPlayIcon = '';
let lastControlsDisabled = null;
let lastSaving = null;

function render() {
  const [status, detail] = message();
  setText(ui.status, status);
  const isTrack = status === currentTrack()?.title;
  ui.status.classList.toggle('is-track', isTrack); // long titles are cut off after two lines
  if (ui.status.title !== (isTrack ? status : '')) ui.status.title = isTrack ? status : '';
  setText(ui.detail, detail);
  renderTime();
  setText(ui.paused, isTrack && play === 'paused' ? 'Paused' : '');
  ui.steps.hidden = !soundDisabled();
  ui.connect.hidden = !supported || connected;
  ui.controls.hidden = !stream || connecting;
  document.body.classList.toggle('is-playing', play === 'playing');

  const active = isActive();
  setText(ui.playLabel, active ? 'Pause' : 'Play');
  ui.play.ariaDisabled = play === 'starting' ? 'true' : null; // nothing to pause yet; keeps the focus
  const iconPath = active ? 'M5 4h5v16H5zM14 4h5v16h-5z' : 'M6 4l15 8-15 8z';
  if (iconPath !== lastPlayIcon) {
    lastPlayIcon = iconPath;
    ui.playIcon.setAttribute('d', iconPath);
  }

  const controlsDisabled = !output;
  if (controlsDisabled !== lastControlsDisabled) {
    lastControlsDisabled = controlsDisabled;
    for (const control of TRANSPORT_CONTROLS) control.disabled = controlsDisabled;
  }

  let keysNote = '';
  if (midiBlocked) keysNote = 'To use these buttons, allow MIDI devices in the site settings next to the address, then reload.';
  else if (midiBusy) keysNote = 'Another app is controlling the BC-1. Close it, then reload.';
  else if (!output && !midiRefreshing) keysNote = 'Can’t find the BC-1’s controls. Unplug it and plug it back in.';
  setText(ui.keysNote, keysNote);

  if (play !== 'playing') cueNote = '';
  if (play !== 'playing' || !output) saving = false;
  ui.saveCue.disabled = play !== 'playing' || !output;
  setText(ui.saveCue, saving ? 'Cancel' : 'Save cue');
  const saveTitle = saving ? 'Cancel saving a cue' : 'Save this spot on the disc';
  if (ui.saveCue.title !== saveTitle) ui.saveCue.title = saveTitle;
  ui.saveCue.parentElement.classList.toggle('is-saving', saving);
  ui.saveCue.ariaLabel = saving ? saveTitle : null;
  if (saving !== lastSaving) {
    lastSaving = saving;
    ui.cues.forEach((button, i) => { button.ariaLabel = button.title = saving ? `Replace cue ${i + 1}` : `Jump to cue ${i + 1}`; });
  }
  setText(ui.cueNote, saving ? 'Choose the cue to replace.' : cueNote);

  if (play !== 'playing' && play !== 'paused') picking = false;
  if (album) {
    const { index, sure } = follower;
    ui.tracks.classList.toggle('is-picking', picking);
    const nextDisabled = !output && !picking;
    if (nextDisabled !== tracksDisabled) {
      tracksDisabled = nextDisabled;
      for (const item of ui.tracks.children) item.firstElementChild.disabled = nextDisabled;
    }
    const nextActive = index !== null ? ui.tracks.children[index]?.firstElementChild ?? null : null;
    if (nextActive !== activeTrackBtn) {
      activeTrackBtn?.removeAttribute('aria-current');
      nextActive?.setAttribute('aria-current', 'true');
      activeTrackBtn = nextActive;
    }
    ui.pick.hidden = play !== 'playing' && play !== 'paused';
    ui.pick.ariaLabel = picking ? 'Cancel choosing the playing track' : null;
    setText(ui.pick, picking ? 'Cancel' : 'Choose the playing track');
    let note = '';
    if (picking) note = 'Choose the track that’s playing.';
    else if (!sure) note = 'This may be the wrong track.';
    setText(ui.trackNote, note);
  }
  ui.newDisc.hidden = play !== 'idle' || !(trace.count || album);
}

// Start

const supported = Boolean(navigator.requestMIDIAccess && navigator.mediaDevices?.getUserMedia && window.AudioContext && navigator.mediaSession);

function setVolume(percent) {
  ui.volume.value = percent;
  ui.volume.style.setProperty('--to', `${percent}%`);
  speaker.volume = (percent / 100) ** 2; // closer to how loudness is heard
}

ui.volume.addEventListener('input', () => setVolume(ui.volume.value));
ui.volume.addEventListener('change', () => {
  try { localStorage.setItem('volume', ui.volume.value); } catch { /* private window */ }
});

ui.connect.addEventListener('click', () => { asking = true; connect(); });
ui.play.addEventListener('click', () => (play === 'playing' ? pauseDisc() : startDisc()));
ui.stop.addEventListener('click', COMMANDS.stop);
ui.next.addEventListener('click', COMMANDS.next);
ui.previous.addEventListener('click', COMMANDS.previous);

let pendingSpeedFrame = 0;

ui.speed.addEventListener('input', () => {
  const value = Number(ui.speed.value);
  setSpeed(value);
  if (pendingSpeedFrame) return;
  pendingSpeedFrame = requestAnimationFrame(() => {
    pendingSpeedFrame = 0;
    const latest = Number(ui.speed.value);
    if (latest === lastSentSpeed) return;
    if (send(CONTROL.speed, latest)) lastSentSpeed = latest;
  });
});

ui.speedReset.addEventListener('click', () => {
  if (pendingSpeedFrame) { cancelAnimationFrame(pendingSpeedFrame); pendingSpeedFrame = 0; }
  setSpeed(NORMAL_SPEED);
  if (send(CONTROL.speed, NORMAL_SPEED)) lastSentSpeed = NORMAL_SPEED;
});

ui.cues.forEach((button, i) => button.addEventListener('click', () => useCue(i)));
ui.saveCue.addEventListener('click', () => { saving = !saving; cueNote = ''; render(); });

ui.query.addEventListener('focus', () => {
  const link = document.createElement('link');
  link.rel = 'preconnect';
  link.href = 'https://musicbrainz.org';
  link.crossOrigin = 'anonymous';
  document.head.append(link);
}, { once: true });

ui.search.addEventListener('submit', search);
ui.more.addEventListener('click', showMoreResults);
ui.pick.addEventListener('click', () => { picking = !picking; render(); });
ui.change.addEventListener('click', () => { setAlbum(null); ui.query.focus(); });
ui.cover.addEventListener('error', () => { ui.cover.hidden = true; });
ui.newDisc.addEventListener('click', () => {
  trace.clear();
  played = awaySince = 0;
  setAlbum(null);
  ui.play.focus();
});

let saved = null;
try { saved = localStorage.getItem('volume'); } catch { /* private window */ }
setVolume(saved ?? 60);
setSpeed(NORMAL_SPEED);
trace.init();

if (supported) {
  setUpMediaKeys();
  const granted = await Promise.all(['microphone', 'midi'].map((name) =>
    navigator.permissions.query({ name }).then((p) => p.state === 'granted', () => false)));
  // Nothing is drawn before this point, so a returning visitor never sees the Connect button flash by.
  try { setAlbum(JSON.parse(localStorage.getItem('album'))); } catch { /* none saved */ }
  if (granted.every(Boolean)) connect();
}
render();
