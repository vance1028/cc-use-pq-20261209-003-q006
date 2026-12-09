import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodeFrame } from '../capture/frame.js';
import { DEMO_ORIGIN } from '../capture/controller.js';
import { mergeSegments } from '../capture/merge.js';
import { ingestCase, inspectCase, replayCase } from '../archive/case.js';
import { investigateCase } from '../archive/investigate.js';
import { compareCases } from '../archive/compare.js';
import { diffSignoffs, signoffCase, submitSupplement } from '../archive/handover.js';

const W = DEMO_ORIGIN;
const DEVICE = 1;
const BASE = 0x101000;
const PC = { request: 0x14, picture: 0x34, assist: 0x78, underrun: 0xa8, restore: 0xd0, stop: 0xf4 };

const boot = (seq, tick, epoch = 1) => encodeFrame({ kind: 'boot', device: DEVICE, seq, tick, epoch });
const clock = (seq, tick, wallMs) => encodeFrame({ kind: 'clock', device: DEVICE, seq, tick, wallMs });
const load = (seq, tick) => encodeFrame({ kind: 'load', device: DEVICE, seq, tick,
  image: 1, base: BASE, span: 0x100, generation: 1 });
const unload = (seq, tick) => encodeFrame({ kind: 'unload', device: DEVICE, seq, tick, generation: 1 });
const cue = (name, seq, tick, value = 0) => encodeFrame({ kind: 'sample', device: DEVICE, seq, tick,
  pc: BASE + PC[name], value });

// 设备实际动作（按序）：开映请求准时，画面迟到 5ms，随后信号停顿；
// 辅助声道与恢复帧在途中丢失，夜班在电影放完前签收，补采随后送达。
const frames = [
  boot(0, 1000),
  clock(1, 1000, W),
  load(2, 1000),
  clock(3, 1010, W + 10),
  cue('request', 4, 1030),
  clock(5, 1050, W + 50),
  cue('picture', 6, 1055),
  cue('underrun', 7, 1060, 7),
  clock(8, 1068, W + 68),
  cue('assist', 9, 1069),
  cue('restore', 10, 1082),
  clock(11, 1100, W + 100),
  cue('stop', 12, 1120),
  clock(13, 1140, W + 140),
  unload(14, 1140),
  clock(15, 1150, W + 150)
];
const segmentA = Buffer.concat([0, 1, 2, 3, 4, 5, 6, 7, 8, 11].map(index => frames[index]));
const segmentB = Buffer.concat([9, 10, 12, 13, 14, 15].map(index => frames[index]));
const segmentDup = Buffer.concat([frames[3], frames[4], frames[5]]);
const finalCapture = Buffer.concat(frames);

// 反证场景：画面帧本身已签收，但为它计时的时钟锚点在途中丢失（序号 5 的缺口），
// 首签只能留下未定；补采的时钟帧按实际发生时间归位后，画面被证明准时。
const counterFrames = [
  boot(0, 1000),
  clock(1, 1000, W),
  load(2, 1000),
  clock(3, 1010, W + 10),
  cue('request', 4, 1030),
  clock(5, 1040, W + 40),
  cue('picture', 6, 1045),
  clock(7, 1068, W + 68)
];
const segmentC = Buffer.concat([0, 1, 2, 3, 4, 6, 7].map(index => counterFrames[index]));
const segmentD = Buffer.concat([counterFrames[5]]);
const segmentConflict = Buffer.concat([cue('picture', 6, 1046)]);

const scheduleDoc = {
  version: 1,
  screenings: [{
    id: 'city-late', venue: 'Training City Hall', device: DEVICE,
    opensMs: W + 10, closesMs: W + 135, pictureDueMs: W + 50, assistDueMs: W + 70,
    assistRequired: true
  }]
};

const symbols = await readFile(new URL('../fixtures/symbols.json', import.meta.url));

async function setup(t) {
  const directory = await mkdtemp(join(tmpdir(), 'projection-handover-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const paths = {
    segmentA: join(directory, 'shift-a.lux'),
    segmentB: join(directory, 'backfill-b.lux'),
    segmentC: join(directory, 'shift-c.lux'),
    segmentD: join(directory, 'backfill-d.lux'),
    segmentDup: join(directory, 'duplicate.lux'),
    segmentConflict: join(directory, 'conflict.lux'),
    final: join(directory, 'final.lux'),
    symbols: join(directory, 'symbols.json'),
    schedule: join(directory, 'schedule.json')
  };
  await writeFile(paths.segmentA, segmentA);
  await writeFile(paths.segmentB, segmentB);
  await writeFile(paths.segmentC, segmentC);
  await writeFile(paths.segmentD, segmentD);
  await writeFile(paths.segmentDup, segmentDup);
  await writeFile(paths.segmentConflict, segmentConflict);
  await writeFile(paths.final, finalCapture);
  await writeFile(paths.symbols, symbols);
  await writeFile(paths.schedule, JSON.stringify(scheduleDoc));
  return { directory, paths, root: join(directory, 'store') };
}

const firstSignoff = (root, paths, segment = 'segmentA') =>
  signoffCase(root, { capture: paths[segment], symbols: paths.symbols, schedule: paths.schedule });

const cityOf = report => report.screenings.find(row => row.id === 'city-late');

test('phase sign-off separates established facts, pending actions and provable anomalies', async t => {
  const { paths, root } = await setup(t);
  const first = await firstSignoff(root, paths);
  assert.equal(first.receipt.kind, 'handover');
  assert.equal(first.receipt.phase, 1);
  assert.equal(first.receipt.previous, null);
  assert.equal(first.receipt.objects.segments.length, 1);
  const repeat = await firstSignoff(root, paths);
  assert.equal(repeat.id, first.id);
  const loaded = await inspectCase(root, first.id);
  assert.deepEqual(await replayCase(root, first.id), loaded);
  const city = cityOf(loaded.report);
  assert.equal(city.request.state, 'observed');
  assert.equal(city.picture.state, 'late');
  assert.equal(city.picture.delayMs, 5);
  assert.equal(city.assist.state, 'undetermined');
  assert.equal(city.stop.state, 'undetermined');
  assert.equal(city.interruptions.length, 1);
  assert.equal(city.interruptions[0].state, 'end-undetermined');
  assert.equal(city.interruptions[0].durationMs, null);
  assert.equal(city.interruptions[0].reasonCode, 7);
  assert.equal(city.coverage, 'partial');
  assert.equal(city.disposition, 'review');
});

test('backfill lands at its actual occurrence and proven lateness survives re-handover', async t => {
  const { paths, root } = await setup(t);
  const first = await firstSignoff(root, paths);
  const supplement = await submitSupplement(root, paths.segmentB);
  assert.equal((await submitSupplement(root, paths.segmentB)).id, supplement.id);
  const second = await signoffCase(root, { previous: first.id, supplements: supplement.id });
  assert.equal(second.receipt.phase, 2);
  assert.equal(second.receipt.previous, first.id);
  assert.deepEqual(second.receipt.objects.segments.map(item => item.sha256),
    [first.receipt.objects.segments[0].sha256, supplement.id]);
  const city = cityOf((await inspectCase(root, second.id)).report);
  assert.equal(city.picture.state, 'late');
  assert.equal(city.picture.delayMs, 5);
  assert.equal(city.assist.state, 'on-time');
  assert.equal(city.stop.state, 'observed');
  assert.equal(city.interruptions[0].state, 'restored');
  assert.equal(city.interruptions[0].durationMs, 22);
  assert.equal(city.coverage, 'complete');
  assert.equal(city.disposition, 'review');

  const diff = await diffSignoffs(root, first.id, second.id);
  assert.deepEqual(diff.phases, { before: 1, after: 2 });
  const row = diff.screenings.find(entry => entry.id === 'city-late');
  assert.equal(row.status, 'changed');
  assert.ok(!row.markers.some(marker => marker.marker === 'picture'));
  const assist = row.markers.find(marker => marker.marker === 'assist');
  assert.deepEqual([assist.before, assist.after], ['undetermined', 'on-time']);
  const stop = row.markers.find(marker => marker.marker === 'stop');
  assert.deepEqual([stop.before, stop.after], ['undetermined', 'observed']);
  assert.equal(row.interruptions.before[0].ending, 'end-undetermined');
  assert.equal(row.interruptions.after[0].ending, 'restored');
  assert.equal(row.interruptions.after[0].durationMs, 22);
  const sources = new Map(row.evidence.map(entry => [entry.offset, entry.source]));
  assert.deepEqual([...sources.keys()], [280, 320, 360, 400, 440, 480, 520]);
  assert.equal(sources.get(280), 'signed');
  assert.equal(sources.get(320), 'signed');
  assert.equal(sources.get(360), 'signed');
  assert.equal(sources.get(400), 'supplement');
  assert.equal(sources.get(440), 'supplement');
  assert.equal(sources.get(480), 'supplement');
  assert.equal(sources.get(520), 'supplement');
  const backfill = row.evidence.find(entry => entry.offset === 400);
  assert.equal(backfill.segment, 1);
  assert.equal(backfill.segmentOffset, 0);
  assert.equal(backfill.sha256, supplement.id);

  const detail = await investigateCase(root, second.id, 'city-late');
  assert.ok(detail.frames.every(frame => frame.status === 'verified-frame'));
  const assistFrame = detail.frames.find(frame => frame.purposes.includes('assist'));
  assert.equal(assistFrame.offset, 400);
  assert.equal(assistFrame.record.pc, BASE + PC.assist);

  const comparison = await compareCases(root, first.id, second.id);
  assert.equal(comparison.screenings[0].status, 'inconclusive');
});

test('late-delivered counter-evidence is ordered by occurrence and may correct a signed conclusion', async t => {
  const { paths, root } = await setup(t);
  const first = await firstSignoff(root, paths, 'segmentC');
  assert.equal(cityOf((await inspectCase(root, first.id)).report).picture.state, 'undetermined');
  const supplement = await submitSupplement(root, paths.segmentD);
  const second = await signoffCase(root, { previous: first.id, supplements: supplement.id });
  const city = cityOf((await inspectCase(root, second.id)).report);
  assert.equal(city.picture.state, 'on-time');
  assert.equal(city.picture.delayMs, 0);
  const diff = await diffSignoffs(root, first.id, second.id);
  const row = diff.screenings[0];
  assert.equal(row.status, 'changed');
  const picture = row.markers.find(marker => marker.marker === 'picture');
  assert.deepEqual([picture.before, picture.after], ['undetermined', 'on-time']);
  const backfill = row.evidence.filter(entry => entry.source === 'supplement');
  assert.equal(backfill.length, 1);
  assert.equal(backfill[0].offset, 280);
  assert.equal(backfill[0].segment, 1);
  assert.equal(backfill[0].segmentOffset, 0);
  assert.equal(backfill[0].sha256, supplement.id);
  assert.ok(row.evidence.some(entry => entry.offset === 200 && entry.source === 'signed'));
  const signed = cityOf((await inspectCase(root, first.id)).report);
  assert.equal(signed.picture.state, 'undetermined');
});

test('resubmitted or already-effective supplements cannot take effect twice', async t => {
  const { paths, root } = await setup(t);
  const first = await firstSignoff(root, paths);
  const supplement = await submitSupplement(root, paths.segmentB);
  const second = await signoffCase(root, { previous: first.id, supplements: supplement.id });
  await assert.rejects(() => signoffCase(root, { previous: second.id, supplements: supplement.id }),
    /already effective/);
  const self = await submitSupplement(root, paths.segmentA);
  assert.equal(self.id, first.receipt.objects.segments[0].sha256);
  await assert.rejects(() => signoffCase(root, { previous: second.id, supplements: self.id }),
    /already effective/);
  const duplicate = await submitSupplement(root, paths.segmentDup);
  const third = await signoffCase(root, { previous: second.id, supplements: duplicate.id });
  const before = cityOf((await inspectCase(root, second.id)).report);
  const after = cityOf((await inspectCase(root, third.id)).report);
  assert.deepEqual(after, before);
  assert.equal(after.picture.state, 'late');
  const diff = await diffSignoffs(root, second.id, third.id);
  assert.ok(diff.screenings.every(row => row.status === 'stable'));
});

test('chain operations reject foreign, reversed or malformed input', async t => {
  const { paths, root } = await setup(t);
  const first = await firstSignoff(root, paths);
  const other = await firstSignoff(root, paths, 'segmentC');
  const supplement = await submitSupplement(root, paths.segmentB);
  const second = await signoffCase(root, { previous: first.id, supplements: supplement.id });
  const ingested = await ingestCase(root, {
    capture: paths.final, symbols: paths.symbols, schedule: paths.schedule
  });
  await assert.rejects(() => signoffCase(root, { previous: ingested.id, supplements: supplement.id }),
    /not a phase sign-off/);
  await assert.rejects(() => diffSignoffs(root, ingested.id, ingested.id), /not a phase sign-off/);
  await assert.rejects(() => diffSignoffs(root, second.id, first.id), /reversed/);
  await assert.rejects(() => diffSignoffs(root, first.id, other.id), /same handover chain/);
  await assert.rejects(() => signoffCase(root, {
    previous: first.id, capture: paths.segmentB, supplements: supplement.id
  }), /only --previous and --supplements/);
  await assert.rejects(() => signoffCase(root, { previous: first.id }), /requires --supplements/);
  await assert.rejects(() => signoffCase(root, { capture: paths.segmentA, symbols: paths.symbols }),
    /missing --schedule/);
  await assert.rejects(() => signoffCase(root, {
    previous: first.id, supplements: `${supplement.id},${supplement.id}`
  }), /duplicate supplement/);
  await assert.rejects(() => inspectCase(root, supplement.id), /ENOENT/);
  await assert.rejects(() => signoffCase(root, { previous: first.id, supplements: '0'.repeat(64) }),
    /ENOENT/);
});

test('tampering with a chain segment breaks replay of the signed receipt', async t => {
  const { paths, root } = await setup(t);
  const first = await firstSignoff(root, paths);
  const supplement = await submitSupplement(root, paths.segmentB);
  const second = await signoffCase(root, { previous: first.id, supplements: supplement.id });
  assert.equal((await replayCase(root, second.id)).id, second.id);
  const path = join(root, 'objects', second.receipt.objects.segments[1].sha256);
  const original = await readFile(path);
  const tampered = Buffer.from(original);
  tampered[5] ^= 1;
  await writeFile(path, tampered);
  await assert.rejects(() => replayCase(root, second.id), /object integrity mismatch/);
  await assert.rejects(() => investigateCase(root, second.id, 'city-late'), /object integrity mismatch/);
  await writeFile(path, original);
  assert.equal((await replayCase(root, second.id)).id, second.id);
});

test('conflicting backfill degrades conservatively instead of entrenching the signed view', async t => {
  const { paths, root } = await setup(t);
  const first = await firstSignoff(root, paths, 'segmentC');
  const supplement = await submitSupplement(root, paths.segmentD);
  const second = await signoffCase(root, { previous: first.id, supplements: supplement.id });
  assert.equal(cityOf((await inspectCase(root, second.id)).report).picture.state, 'on-time');
  const conflict = await submitSupplement(root, paths.segmentConflict);
  const third = await signoffCase(root, { previous: second.id, supplements: conflict.id });
  const report = (await inspectCase(root, third.id)).report;
  assert.equal(cityOf(report).picture.state, 'undetermined');
  assert.equal(cityOf(report).disposition, 'insufficient');
  assert.ok(report.reconstruction.issues.some(issue => issue.code === 'sequence-conflict'));
});

test('the one-time final archive stays available and agrees with the chain outcome', async t => {
  const { paths, root } = await setup(t);
  const first = await firstSignoff(root, paths);
  const supplement = await submitSupplement(root, paths.segmentB);
  const second = await signoffCase(root, { previous: first.id, supplements: supplement.id });
  const final = await ingestCase(root, {
    capture: paths.final, symbols: paths.symbols, schedule: paths.schedule
  });
  assert.deepEqual(final.totals, { clear: 0, review: 1, insufficient: 0 });
  const city = cityOf((await inspectCase(root, final.id)).report);
  assert.equal(city.picture.state, 'late');
  assert.equal(city.assist.state, 'on-time');
  assert.equal(city.interruptions[0].durationMs, 22);
  assert.equal(city.coverage, 'complete');
  const states = row => [row.request.state, row.picture.state, row.assist.state, row.stop.state,
    row.disposition];
  assert.deepEqual(states(city), states(cityOf((await inspectCase(root, second.id)).report)));
});

test('merged segments rebase offsets and order records by device sequence, not delivery', async () => {
  const decoded = await mergeSegments([[segmentB], [segmentA]]);
  assert.deepEqual(decoded.records.map(record => record.seq),
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
  assert.equal(decoded.byteLength, segmentA.length + segmentB.length);
  assert.equal(decoded.records[0].offset, segmentB.length);
  assert.equal(decoded.records.find(record => record.seq === 9).offset, 0);
  assert.equal(decoded.issueCount, 0);
});
