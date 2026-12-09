import { Buffer } from 'node:buffer';
import { createReadStream } from 'node:fs';
import { CAPTURE_LIMIT, ObjectStore, REPORT_LIMIT, requireDigest } from './objects.js';
import { JSON_LIMIT } from '../screening/analyze.js';
import { analyzeStored, readAnyReceipt, RECEIPT_LIMIT, replayCase } from './case.js';
import { transitionReports } from '../screening/transitions.js';

const ANALYSIS = 'projection-evidence/v1';

function bytes(value) {
  return Buffer.from(JSON.stringify(value) + '\n', 'utf8');
}

function parseSupplementIds(value) {
  if (!value) throw new Error('continuation sign-off requires --supplements');
  const ids = value.split(',');
  const seen = new Set();
  for (const id of ids) {
    requireDigest(id);
    if (seen.has(id)) throw new Error(`duplicate supplement: ${id}`);
    seen.add(id);
  }
  return ids;
}

async function loadHandoverReceipt(store, id) {
  const receipt = readAnyReceipt(await store.read('receipts', id, RECEIPT_LIMIT));
  if (receipt.kind !== 'handover') throw new Error(`receipt is not a phase sign-off: ${id}`);
  return receipt;
}

async function commitSignoff(store, receipt, report) {
  const saved = await store.put('receipts', [bytes(receipt)], RECEIPT_LIMIT);
  return { id: saved.sha256, receipt, totals: report.totals };
}

async function startChain(store, options) {
  for (const role of ['capture', 'symbols', 'schedule']) {
    if (!options[role]) throw new Error(`missing --${role}`);
  }
  const objects = {};
  for (const role of ['capture', 'symbols', 'schedule']) {
    const limit = role === 'capture' ? CAPTURE_LIMIT : JSON_LIMIT;
    objects[role] = await store.put('objects', createReadStream(options[role]), limit);
  }
  const receipt = {
    version: 1, analysis: ANALYSIS, kind: 'handover', phase: 1, previous: null,
    objects: { segments: [objects.capture], symbols: objects.symbols, schedule: objects.schedule }
  };
  const report = await analyzeStored(store, receipt);
  receipt.objects.report = await store.put('objects', [bytes(report)], REPORT_LIMIT);
  return commitSignoff(store, receipt, report);
}

async function continueChain(store, options) {
  if (options.capture || options.symbols || options.schedule) {
    throw new Error('continuation sign-off takes only --previous and --supplements');
  }
  const ids = parseSupplementIds(options.supplements);
  requireDigest(options.previous);
  const previous = await loadHandoverReceipt(store, options.previous);
  const segments = [...previous.objects.segments];
  const effective = new Set(segments.map(item => item.sha256));
  for (const id of ids) {
    if (effective.has(id)) throw new Error(`supplement already effective in this chain: ${id}`);
    segments.push(await store.probe('objects', id, CAPTURE_LIMIT));
  }
  const receipt = {
    version: 1, analysis: ANALYSIS, kind: 'handover',
    phase: previous.phase + 1, previous: options.previous,
    objects: {
      segments, symbols: previous.objects.symbols, schedule: previous.objects.schedule
    }
  };
  const report = await analyzeStored(store, receipt);
  receipt.objects.report = await store.put('objects', [bytes(report)], REPORT_LIMIT);
  return commitSignoff(store, receipt, report);
}

export async function submitSupplement(root, capturePath) {
  const store = new ObjectStore(root);
  const saved = await store.put('objects', createReadStream(capturePath), CAPTURE_LIMIT);
  return { id: saved.sha256, bytes: saved.bytes };
}

export async function signoffCase(root, options) {
  const store = new ObjectStore(root);
  return options.previous ? continueChain(store, options) : startChain(store, options);
}

async function reaches(store, fromId, fromReceipt, targetId) {
  let id = fromId;
  let receipt = fromReceipt;
  for (;;) {
    if (id === targetId) return true;
    if (receipt.kind !== 'handover' || receipt.previous === null) return false;
    id = receipt.previous;
    receipt = readAnyReceipt(await store.read('receipts', id, RECEIPT_LIMIT));
  }
}

async function assertChain(store, before, after) {
  if (await reaches(store, after.id, after.receipt, before.id)) return;
  if (await reaches(store, before.id, before.receipt, after.id)) {
    throw new Error('before and after sign-offs are reversed');
  }
  throw new Error('receipts are not in the same handover chain');
}

function segmentIndex(bases, offset) {
  let low = 0;
  let high = bases.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (bases[middle] <= offset) low = middle + 1;
    else high = middle;
  }
  return low - 1;
}

function evidenceOffsets(entry) {
  const offsets = new Set();
  for (const marker of entry.markers ?? []) {
    for (const offset of marker.afterOffsets) offsets.add(offset);
  }
  for (const item of entry.interruptions?.after ?? []) {
    for (const offset of item.offsets) offsets.add(offset);
  }
  return [...offsets].sort((a, b) => a - b);
}

function attribute(afterReceipt, signedCount, offsets) {
  const segments = afterReceipt.objects.segments;
  const bases = [];
  let base = 0;
  for (const segment of segments) {
    bases.push(base);
    base += segment.bytes;
  }
  return offsets.map(offset => {
    const index = segmentIndex(bases, offset);
    return {
      offset, segment: index, segmentOffset: offset - bases[index],
      sha256: segments[index].sha256, source: index < signedCount ? 'signed' : 'supplement'
    };
  });
}

export async function diffSignoffs(root, beforeId, afterId) {
  requireDigest(beforeId);
  requireDigest(afterId);
  const store = new ObjectStore(root);
  const before = await replayCase(root, beforeId);
  const after = beforeId === afterId ? before : await replayCase(root, afterId);
  for (const entry of [before, after]) {
    if (entry.receipt.kind !== 'handover') {
      throw new Error(`receipt is not a phase sign-off: ${entry.id}`);
    }
  }
  await assertChain(store, before, after);
  const signed = before.receipt.objects.segments;
  const merged = after.receipt.objects.segments;
  if (merged.length < signed.length ||
      signed.some((item, index) => item.sha256 !== merged[index].sha256)) {
    throw new Error('handover chain segments diverge');
  }
  const transitions = transitionReports(before.report, after.report);
  for (const entry of transitions.screenings) {
    if (entry.status !== 'changed') continue;
    entry.evidence = attribute(after.receipt, signed.length, evidenceOffsets(entry));
  }
  return {
    before: before.id, after: after.id,
    phases: { before: before.receipt.phase, after: after.receipt.phase },
    ...transitions
  };
}
