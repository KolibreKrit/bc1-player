// Run with: node --test
import test from 'node:test';
import assert from 'node:assert/strict';
import { Follower } from '../follow.js';

const LOUD = 0.2, ZERO = 0, HISS = 4e-4;
const run = (f, seconds, level = LOUD, speed = 1) => { for (let i = 0; i < Math.round(seconds * 10); i += 1) f.tick(0.1, level, speed); };
const started = (lengths, index = 0) => { const f = new Follower(lengths); f.begin(index); run(f, 0.1); run(f, 0.7, ZERO); run(f, 0.1); return f; };
const near = (actual, expected, by = 0.25) => assert.ok(Math.abs(actual - expected) <= by, `${actual} is not near ${expected}`);

test('a skip starts counting when the sound comes back', () => {
  const f = new Follower([100, 100]); f.begin(1);
  run(f, 0.2); run(f, 0.8, ZERO); run(f, 5);
  assert.equal(f.index, 1); near(f.at, 5); assert.ok(f.sure);
});
test('the gap between tracks corrects a count that is behind', () => {
  const f = started([100, 100]); run(f, 96); run(f, 0.5, HISS); run(f, 1);
  assert.equal(f.index, 1); near(f.at, 1);
});
test('the gap between tracks corrects a count that is ahead', () => {
  const f = started([100, 100]); run(f, 103); assert.equal(f.index, 1);
  run(f, 0.5, ZERO); run(f, 1); assert.equal(f.index, 1); near(f.at, 1);
});
test('albums without gaps move on by the clock', () => {
  const f = started([20, 30, 40]); run(f, 55); assert.equal(f.index, 2); near(f.at, 5);
});
test('speed changes how fast the count runs', () => {
  const f = started([100, 100]); run(f, 40, LOUD, 1.5); near(f.at, 60); run(f, 40, LOUD, 0.5); near(f.at, 80);
});
test('a quiet moment in the middle of a track is not a track change', () => {
  const f = started([100, 100]); run(f, 50); run(f, 1, HISS); run(f, 1); assert.equal(f.index, 0); near(f.at, 52); assert.ok(f.sure);
});
test('a skip made on the BC-1 is noticed', () => {
  const f = started([100, 100]); run(f, 50); run(f, 0.8, ZERO); run(f, 1); assert.ok(!f.sure);
});
test('a long pause made on the BC-1 does not run the clock', () => {
  const f = started([100, 100]); run(f, 50); run(f, 10, ZERO); run(f, 1); assert.equal(f.index, 0); near(f.at, 51);
});
test('previous restarts the track, or goes back if pressed early', () => {
  const f = started([100, 100, 100], 2); run(f, 5); f.previous(); assert.equal(f.index, 2);
  f.previous(); assert.equal(f.index, 1); f.previous(); f.previous(); f.previous(); assert.equal(f.index, 0);
});
test('next does nothing on the last track', () => {
  const f = started([100, 100], 1); run(f, 5); f.next(); assert.equal(f.index, 1); near(f.at, 5);
});
test('a track set by hand moves on at the next clear gap', () => {
  const f = new Follower([100, 100, 100]); f.set(1); run(f, 30); assert.equal(f.at, null);
  run(f, 0.6, ZERO); run(f, 2); assert.equal(f.index, 2); near(f.at, 2);
});
test('unknown lengths wait for a gap, and the last track ends where it should', () => {
  const f = started([null, 30]); run(f, 500); assert.equal(f.index, 0); near(f.at, 500, 1);
  const g = started([10, 30], 1); run(g, 60); assert.equal(g.index, 1); assert.equal(g.at, 30);
});
