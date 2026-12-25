// Track names and lengths from MusicBrainz, covers from the Cover Art Archive.

const API = 'https://musicbrainz.org/ws/2/release';
const SPACING = 1100; // MusicBrainz allows one request a second
const CACHE_LIMIT = 50;
let askedAt = 0;

const searchCache = new Map();
const releaseCache = new Map();

function getCached(cache, key) {
  if (!cache.has(key)) return undefined;
  const value = cache.get(key);
  // Refresh insertion order for LRU eviction.
  cache.delete(key);
  cache.set(key, value);
  return value;
}

function remember(cache, key, value) {
  if (cache.has(key)) cache.delete(key);
  else if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value);
  cache.set(key, value);
}

function pause(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return; }
    const onAbort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function ask(url, signal) {
  for (let attempt = 1; ; attempt += 1) {
    await pause(Math.max(0, askedAt + SPACING - Date.now()), signal);
    signal?.throwIfAborted();
    askedAt = Date.now();
    const response = await fetch(url, { signal });
    if (response.ok) return response.json();
    if (response.status !== 503 || attempt === 6) throw new Error(`MusicBrainz answered ${response.status}`);
  }
}

const credit = (names = []) => names.map((n) => n.name + (n.joinphrase ?? '')).join('');
const isCd = (medium) => /CD/.test(medium.format ?? '');

// One entry for each different disc. The same album often exists as dozens of pressings.
export function toDiscs(releases) {
  const discs = releases.flatMap((release) => (release.media ?? []).map((medium, i) => ({
    id: release.id,
    disc: i + 1,
    discs: release.media.length,
    title: release.title,
    artist: credit(release['artist-credit']),
    count: medium['track-count'],
    cd: isCd(medium),
  })));
  const pool = discs.some((d) => d.cd) ? discs.filter((d) => d.cd) : discs;
  const seen = new Set();
  // Ordinary single discs first, then the discs of sets.
  pool.sort((a, b) => (a.discs > 1) - (b.discs > 1));
  return pool.filter((d) => {
    const key = [d.title, d.artist, d.discs > 1 ? d.disc : 0, d.count].join('\n').toLowerCase();
    return !seen.has(key) && seen.add(key);
  });
}

export async function findAlbums(text, signal) {
  const key = text.trim().toLowerCase();
  const cached = getCached(searchCache, key);
  if (cached !== undefined) {
    signal?.throwIfAborted();
    return cached;
  }
  const query = new URLSearchParams({ query: text, dismax: 'true', limit: '50', fmt: 'json' });
  const discs = toDiscs((await ask(`${API}?${query}`, signal)).releases ?? []);
  remember(searchCache, key, discs);
  return discs;
}

export async function loadAlbum({ id, disc }, signal) {
  let release = getCached(releaseCache, id);
  if (release !== undefined) {
    signal?.throwIfAborted();
  } else {
    release = await ask(`${API}/${id}?inc=recordings+artist-credits&fmt=json`, signal);
    remember(releaseCache, id, release);
  }
  const artist = credit(release['artist-credit']);
  return {
    id,
    disc,
    title: release.title,
    artist,
    cover: release['cover-art-archive']?.front ? `https://coverartarchive.org/release/${id}/front-250` : null,
    tracks: release.media[disc - 1].tracks.map((track) => ({
      title: track.title,
      artist: credit(track['artist-credit']) || artist,
      seconds: (track.length ?? track.recording?.length ?? 0) / 1000 || null,
    })),
  };
}
