// Works out which track is playing. The BC-1 never says, so this counts the time and the
// skips sent from the page, and uses the silence between tracks to stay in step.

const QUIET = 1e-3;         // about -60 dB: low enough to be the gap between two tracks
const DIGITAL_SILENCE = 1e-5;
const GAP = 0.3;            // seconds
export const NEAR_END = 6;         // how far the count may be out when a gap is taken as a track change
export const RESTARTS_AFTER = 1.6; // Previous restarts the track from here on, as measured on a BC-1

export class Follower {
  constructor(lengths) {
    this.lengths = lengths; // seconds for each track, or null where unknown
    this.lost();
  }

  lost() {
    this.index = null;
    this.at = null;       // seconds into the track, or null when only the track is known
    this.sure = true;
    this.confirmed = false;
    this.settle();
  }

  unconfirm() {
    this.confirmed = false;
  }

  settle() {
    this.waiting = 0;     // seconds left to wait for a skip to take effect
    this.hold = 0;
    this.sawGap = false;
    this.quiet = 0;
    this.silent = 0;
    this.byClock = false; // moved on because time ran out, with no gap heard yet
  }

  get last() { return this.lengths.length - 1; }

  // The person said which track is playing, or the page knows the exact spot.
  set(index, at = null, confirmed = false) {
    this.settle();
    this.index = index;
    this.at = at;
    this.sure = true;
    this.confirmed = confirmed;
  }

  // A skip was sent: the track starts once the sound has dropped out and come back.
  begin(index, hold = 0, confirmed = false) {
    this.set(index, 0, confirmed);
    this.waiting = 3;
    this.hold = hold;
  }

  next() {
    if (this.index !== null && this.index < this.last) this.begin(this.index + 1, 0, this.confirmed);
  }

  previous() {
    if (this.index === null) return;
    const restarts = this.at === null || this.at > RESTARTS_AFTER;
    const clearBoundary = this.at !== null && (this.at > RESTARTS_AFTER + 1 || this.at < 0.5);
    this.begin(restarts ? this.index : Math.max(0, this.index - 1), 0, this.confirmed && clearBoundary);
  }

  advance(seconds) {
    if (this.at === null) return;
    this.at += seconds;
    while (this.lengths[this.index] && this.at >= this.lengths[this.index]) {
      if (this.index === this.last) { this.at = this.lengths[this.index]; return; }
      this.at -= this.lengths[this.index];
      this.index += 1;
      this.byClock = true;
      this.confirmed = false; // clock-only advance without hearing a track gap
    }
  }

  // Call often while the disc plays. Level is the loudness right now, 0 to 1.
  tick(seconds, level, speed = 1) {
    if (this.index === null) return;
    const silent = level < DIGITAL_SILENCE;

    if (this.hold > 0) { this.hold -= seconds; return; }
    if (this.waiting > 0) {
      this.waiting -= seconds;
      if (silent) { this.sawGap = true; this.waiting = Math.max(this.waiting, 0.1); return; }
      if (!this.sawGap && this.waiting > 0) return;
      this.settle();
    }

    if (level < QUIET) {
      this.quiet += seconds;
      // Digital silence may be a pause made on the BC-1 itself, so the clock waits for it.
      if (silent) this.silent += seconds;
      else this.advance(seconds * speed);
      return;
    }
    if (this.quiet > 0) this.gapEnded(speed);
    this.advance(seconds * speed);
    if (this.byClock && this.at > NEAR_END) this.byClock = false;
  }

  gapEnded(speed) {
    const { quiet, silent } = this;
    this.quiet = this.silent = 0;
    const left = this.at === null ? null : (this.lengths[this.index] ?? Infinity) - this.at;

    if (quiet >= GAP && this.byClock && this.at <= NEAR_END) {
      this.at = 0; // the clock was slightly early; the track starts here
      this.byClock = false;
    } else if (this.index < this.last && (left === null ? quiet >= 0.5 : quiet >= GAP && left <= NEAR_END)) {
      this.index += 1;
      this.at = 0;
    } else {
      if (silent >= 0.5) this.confirmed = false;
      if (silent < 3) {
        if (silent >= 0.5) this.sure = false; // sounds like a skip made on the BC-1
        this.advance(silent * speed);
      }
    }
  }
}

// Compute the MIDI button presses to reach `index`. Relative skips are only used when
// the current position is confirmed, settled, and safely away from track boundaries;
// otherwise home back to track 1 (going back never passes track 1) and count forward.
export function planTrackPresses(follower, index, wasPlaying, controls) {
  const count = follower.lengths.length;
  if (
    wasPlaying
    && follower.confirmed
    && follower.sure
    && follower.index !== null
    && follower.at !== null
    && follower.waiting <= 0
    && follower.hold <= 0
    && !follower.byClock
  ) {
    const length = follower.lengths[follower.index];
    const awayFromEnd = length !== null && (length - follower.at) > NEAR_END;
    if (awayFromEnd) {
      if (index > follower.index) {
        return { presses: Array(index - follower.index).fill(controls.next), confirmed: true };
      }
      if (follower.at > RESTARTS_AFTER + 1 || follower.at < 0.5) {
        const steps = (follower.index - index) + (follower.at > RESTARTS_AFTER ? 1 : 0);
        if (steps > 0) return { presses: Array(steps).fill(controls.previous), confirmed: true };
      }
    }
  }
  return {
    presses: [...Array(count + 5).fill(controls.previous), ...Array(index).fill(controls.next)],
    confirmed: true,
  };
}
