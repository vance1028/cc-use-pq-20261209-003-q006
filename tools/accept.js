import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { encodeFrame } from '../capture/frame.js';
import { DEMO_ORIGIN } from '../capture/controller.js';

const exec = promisify(execFile);
const entry = fileURLToPath(new URL('../bin/projection.js', import.meta.url));
const symbols = fileURLToPath(new URL('../fixtures/symbols.json', import.meta.url));
const schedule = fileURLToPath(new URL('../fixtures/schedule.json', import.meta.url));
const directory = await mkdtemp(join(tmpdir(), 'projection-accept-'));
const archive = join(directory, 'archive');
const input = profile => join(directory, profile + '.lux');
const common = profile => ['--capture', input(profile), '--symbols', symbols, '--schedule', schedule];

async function command(...args) {
  const { stdout } = await exec(process.execPath, [entry, ...args],
    { maxBuffer: 4 * 1024 * 1024, timeout: 10_000, windowsHide: true });
  return JSON.parse(stdout);
}

// 班次交接验收：夜班在电影放完前签收，补采随后送达，继续办理后核对变动。
const W = DEMO_ORIGIN;
const BASE = 0x101000;
const PC = { request: 0x14, picture: 0x34, assist: 0x78, underrun: 0xa8, restore: 0xd0, stop: 0xf4 };
const frame = (kind, seq, tick, fields = {}) => encodeFrame({ kind, device: 1, seq, tick, ...fields });
const clockAt = (seq, tick, wallMs) => frame('clock', seq, tick, { wallMs });
const cueAt = (name, seq, tick, value = 0) =>
  frame('sample', seq, tick, { pc: BASE + PC[name], value });

async function runHandover() {
  const frames = [
    frame('boot', 0, 1000, { epoch: 1 }),
    clockAt(1, 1000, W),
    frame('load', 2, 1000, { image: 1, base: BASE, span: 0x100, generation: 1 }),
    clockAt(3, 1010, W + 10),
    cueAt('request', 4, 1030),
    clockAt(5, 1050, W + 50),
    cueAt('picture', 6, 1055),
    cueAt('underrun', 7, 1060, 7),
    clockAt(8, 1068, W + 68),
    cueAt('assist', 9, 1069),
    cueAt('restore', 10, 1082),
    clockAt(11, 1100, W + 100),
    cueAt('stop', 12, 1120),
    clockAt(13, 1140, W + 140),
    frame('unload', 14, 1140, { generation: 1 }),
    clockAt(15, 1150, W + 150)
  ];
  const pick = indexes => Buffer.concat(indexes.map(index => frames[index]));
  const segmentA = join(directory, 'shift-a.lux');
  const segmentB = join(directory, 'backfill-b.lux');
  const finalCapture = join(directory, 'final.lux');
  const plan = join(directory, 'handover-schedule.json');
  await writeFile(segmentA, pick([0, 1, 2, 3, 4, 5, 6, 7, 8, 11]));
  await writeFile(segmentB, pick([9, 10, 12, 13, 14, 15]));
  await writeFile(finalCapture, Buffer.concat(frames));
  await writeFile(plan, JSON.stringify({
    version: 1,
    screenings: [{
      id: 'city-late', venue: 'Training City Hall', device: 1,
      opensMs: W + 10, closesMs: W + 135, pictureDueMs: W + 50, assistDueMs: W + 70,
      assistRequired: true
    }]
  }));
  const first = await command('signoff', '--archive', archive, '--capture', segmentA,
    '--symbols', symbols, '--schedule', plan);
  assert.equal(first.receipt.kind, 'handover');
  assert.equal(first.receipt.phase, 1);
  const signed = await command('inspect', '--archive', archive, '--id', first.id);
  const signedCity = signed.report.screenings.find(row => row.id === 'city-late');
  assert.equal(signedCity.picture.state, 'late');
  assert.equal(signedCity.assist.state, 'undetermined');
  assert.equal(signedCity.interruptions[0].state, 'end-undetermined');
  const supplement = await command('supplement', '--archive', archive, '--capture', segmentB);
  const second = await command('signoff', '--archive', archive, '--previous', first.id,
    '--supplements', supplement.id);
  assert.equal(second.receipt.phase, 2);
  const continued = await command('replay', '--archive', archive, '--id', second.id);
  const city = continued.report.screenings.find(row => row.id === 'city-late');
  assert.equal(city.picture.state, 'late');
  assert.equal(city.assist.state, 'on-time');
  assert.equal(city.interruptions[0].state, 'restored');
  assert.equal(city.interruptions[0].durationMs, 22);
  const diff = await command('signoff-diff', '--archive', archive,
    '--before', first.id, '--after', second.id);
  const row = diff.screenings.find(entry => entry.id === 'city-late');
  assert.equal(row.status, 'changed');
  assert.ok(row.evidence.some(item => item.source === 'supplement' &&
    item.sha256 === supplement.id));
  assert.ok(!row.markers.some(marker => marker.marker === 'picture'));
  const final = await command('ingest', '--archive', archive, '--capture', finalCapture,
    '--symbols', symbols, '--schedule', plan);
  assert.deepEqual(final.totals, { clear: 0, review: 1, insufficient: 0 });
  return { phases: diff.phases, transitions: diff.totals, final: final.totals };
}

const start = performance.now();
try {
  await mkdir(archive);
  for (const profile of ['incident', 'clear', 'incomplete']) {
    await command('capture', '--out', input(profile), '--profile', profile);
    assert.ok((await readFile(input(profile))).length > 100);
  }
  const healthy = await command('analyze', ...common('clear'));
  assert.equal(healthy.screenings.find(slot => slot.id === 'hill-matinee').disposition, 'clear');
  const damaged = await command('analyze', ...common('incomplete'));
  const city = damaged.screenings.find(slot => slot.id === 'city-matinee');
  assert.equal(city.disposition, 'insufficient');
  assert.equal(city.picture.state, 'undetermined');
  assert.ok(damaged.capture.issues.some(issue => issue.code === 'bad-crc'));
  const saved = await command('ingest', '--archive', archive, ...common('incident'));
  const repeated = await command('ingest', '--archive', archive, ...common('incident'));
  assert.equal(repeated.id, saved.id);
  const checked = await command('replay', '--archive', archive, '--id', saved.id);
  assert.deepEqual(checked.report.totals, { clear: 1, review: 1, insufficient: 0 });
  const detail = await command('investigate', '--archive', archive, '--id', saved.id,
    '--screening', 'city-matinee');
  assert.ok(detail.checks.some(item => item.kind === 'deadline-observed' && item.detail.delayMs === 5));
  const interruption = detail.checks.find(item => item.kind === 'signal-interruption');
  assert.equal(interruption.detail.durationMs, 22);
  assert.ok(detail.frames.some(frame => frame.record.kind === 'load'));
  assert.ok(detail.frames.every(frame => frame.status === 'verified-frame'));
  const handover = await runHandover();
  const elapsedMs = Math.round(performance.now() - start);
  assert.ok(elapsedMs < 25_000);
  console.log(JSON.stringify({
    profiles: ['incident', 'clear', 'incomplete'],
    totals: checked.report.totals,
    corroboratingFrames: detail.frames.length,
    handover,
    elapsedMs
  }));
} finally {
  await rm(directory, { recursive: true, force: true });
}
