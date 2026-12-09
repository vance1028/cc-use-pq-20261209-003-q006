import { Buffer } from 'node:buffer';
import { createReadStream } from 'node:fs';
import { ObjectStore, CAPTURE_LIMIT, REPORT_LIMIT, requireDigest } from './objects.js';
import { analyzeCapture, analyzeSegments, JSON_LIMIT, parseDocument } from '../screening/analyze.js';

export const RECEIPT_LIMIT = 16 * 1024;
const ROLES = ['capture', 'symbols', 'schedule', 'report'];
const HANDOVER_ROLES = ['segments', 'symbols', 'schedule', 'report'];
const LIMITS = {
  capture: CAPTURE_LIMIT, symbols: JSON_LIMIT, schedule: JSON_LIMIT, report: REPORT_LIMIT
};
const MAX_SEGMENTS = 128;

function bytes(value) {
  return Buffer.from(JSON.stringify(value) + '\n', 'utf8');
}

function descriptor(item, limit, role) {
  if (!item || Object.keys(item).length !== 2 ||
      !Number.isSafeInteger(item.bytes) || item.bytes < 0 || item.bytes > limit) {
    throw new TypeError(`invalid receipt object for ${role}`);
  }
  requireDigest(item.sha256);
  return item;
}

function readFinalReceipt(receipt) {
  if (!receipt || receipt.version !== 1 || receipt.analysis !== 'projection-evidence/v1' ||
      receipt.kind !== undefined || !receipt.objects ||
      Object.keys(receipt.objects).length !== ROLES.length) {
    throw new TypeError('invalid archive receipt');
  }
  for (const role of ROLES) descriptor(receipt.objects[role], LIMITS[role], role);
  return receipt;
}

function readHandoverReceipt(receipt) {
  if (!receipt || receipt.version !== 1 || receipt.analysis !== 'projection-evidence/v1' ||
      !Number.isSafeInteger(receipt.phase) || receipt.phase < 1 ||
      !(receipt.previous === null || typeof receipt.previous === 'string') ||
      !receipt.objects || Object.keys(receipt.objects).length !== HANDOVER_ROLES.length) {
    throw new TypeError('invalid handover receipt');
  }
  if (receipt.previous !== null) requireDigest(receipt.previous);
  const { segments, symbols, schedule, report } = receipt.objects;
  if (!Array.isArray(segments) || !segments.length || segments.length > MAX_SEGMENTS) {
    throw new TypeError('invalid handover segments');
  }
  for (const segment of segments) descriptor(segment, CAPTURE_LIMIT, 'segments');
  descriptor(symbols, JSON_LIMIT, 'symbols');
  descriptor(schedule, JSON_LIMIT, 'schedule');
  descriptor(report, REPORT_LIMIT, 'report');
  return receipt;
}

export function readAnyReceipt(buffer) {
  const receipt = parseDocument(buffer, 'receipt');
  return receipt?.kind === 'handover' ? readHandoverReceipt(receipt) : readFinalReceipt(receipt);
}

export function receiptCaptures(receipt) {
  return receipt.kind === 'handover' ? receipt.objects.segments : [receipt.objects.capture];
}

export async function analyzeStored(store, receipt) {
  const { objects } = receipt;
  const [symbols, schedule] = await Promise.all(['symbols', 'schedule'].map(role =>
    store.read('objects', objects[role].sha256, LIMITS[role], objects[role])));
  const segments = receiptCaptures(receipt).map(item => store.streamObject(item, CAPTURE_LIMIT));
  if (receipt.kind === 'handover') return analyzeSegments(segments, symbols, schedule);
  return analyzeCapture(segments[0], symbols, schedule);
}

export async function ingestCase(root, paths) {
  const store = new ObjectStore(root);
  const objects = {};
  for (const role of ['capture', 'symbols', 'schedule']) {
    objects[role] = await store.put('objects', createReadStream(paths[role]), LIMITS[role]);
  }
  const report = await analyzeStored(store, { objects });
  objects.report = await store.put('objects', [bytes(report)], REPORT_LIMIT);
  const receipt = { version: 1, analysis: 'projection-evidence/v1', objects };
  const saved = await store.put('receipts', [bytes(receipt)], RECEIPT_LIMIT);
  return { id: saved.sha256, receipt, totals: report.totals };
}

export async function inspectCase(root, id) {
  const store = new ObjectStore(root);
  const receipt = readAnyReceipt(await store.read('receipts', id, RECEIPT_LIMIT));
  const stored = receipt.objects.report;
  const report = await store.read('objects', stored.sha256, REPORT_LIMIT, stored);
  return { id, receipt, report: JSON.parse(report.toString('utf8')) };
}

export async function replayCase(root, id) {
  const store = new ObjectStore(root);
  const receipt = readAnyReceipt(await store.read('receipts', id, RECEIPT_LIMIT));
  const stored = receipt.objects.report;
  const [saved, report] = await Promise.all([
    store.read('objects', stored.sha256, REPORT_LIMIT, stored),
    analyzeStored(store, receipt)
  ]);
  if (!bytes(report).equals(saved)) throw new Error(`archived report differs from replay: ${id}`);
  return { id, receipt, report };
}
