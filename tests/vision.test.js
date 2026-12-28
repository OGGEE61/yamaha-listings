// Colour check v3: the Icon Blue colour rule, how answers become votes, and how votes combine
const test = require('node:test');
const assert = require('node:assert/strict');
const { isIconBlueHex, voteFromAnswer, combineVotes, referenceImage, REFERENCE } = require('../src/ai/vision').__test;

test('reference card: every "counts" swatch passes the colour rule, every "not" swatch fails', async () => {
  for (const [hex, label] of REFERENCE.counts) assert.equal(isIconBlueHex(hex), true, label);
  for (const [hex, label] of REFERENCE.not) assert.equal(isIconBlueHex(hex), false, label);
  assert.equal(isIconBlueHex('#ffffff'), false);
  assert.equal(isIconBlueHex('not a colour'), false);
  assert.equal(isIconBlueHex('1E4FC8'), true); // without "#"
  const card = await referenceImage();
  assert.equal(card.mimeType, 'image/png');
  assert.ok(card.buf.length > 1000);
});

const answer = (iconic_blue, confidence, parts) => ({ iconic_blue, confidence, reason: 'r', photo: 1, parts });
const blueFender = { part: 'front_fender', colour: 'icon blue', hex: '#0033A0', base: true };
const decal = { part: 'shrouds', colour: 'white', hex: '#1E4FC8', base: false }; // blue only as a sticker
const navy = { part: 'side_panels', colour: 'navy', hex: '#14213D', base: true };

test('a vote keeps its confidence only when its own part colours back it up', () => {
  const backed = voteFromAnswer(answer(true, 0.9, [blueFender]), 'm');
  assert.equal(backed.blue, true);
  assert.equal(backed.p, 0.95);
  assert.equal(backed.parts[0].counts, true);

  const decalOnly = voteFromAnswer(answer(true, 0.95, [decal]), 'm'); // says blue, but only a sticker is blue
  assert.equal(decalOnly.consistent, false);
  assert.equal(decalOnly.p, 0.6);

  const no = voteFromAnswer(answer(false, 0.9, [navy]), 'm');
  assert.equal(no.blue, false);
  assert.equal(no.p, 0.05);

  const missed = voteFromAnswer(answer(false, 0.9, [blueFender]), 'm'); // says no, yet reports an Icon Blue fender
  assert.equal(missed.p, 0.4);

  const junk = voteFromAnswer(answer(false, 0.9, [{ part: 'helmet', hex: '#0033A0', base: true }]), 'm');
  assert.equal(junk.parts.length, 0);
});

test('two agreeing confident votes are confident; disagreement lands near 0.5; one vote is capped', () => {
  const yes = { p: 0.975 }, no = { p: 0.025 };
  const near = (got, blue, confidence) => { assert.equal(got.blue, blue); assert.ok(Math.abs(got.confidence - confidence) < 0.002, String(got.confidence)); };
  near(combineVotes([yes, { p: 0.95 }]), true, 0.9625);
  near(combineVotes([no, { p: 0.05 }]), false, 0.9625);
  assert.deepEqual(combineVotes([yes, no]), { blue: true, confidence: 0.5 });
  assert.deepEqual(combineVotes([yes]), { blue: true, confidence: 0.88 });
});
