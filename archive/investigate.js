import { CAPTURE_LIMIT, ObjectStore } from './objects.js';
import { receiptCaptures, replayCase } from './case.js';
import { selectFrames } from '../capture/describe.js';
import { triage } from '../screening/triage.js';

function corresponding(reference, frame) {
  return frame.status === 'verified-frame' && Object.entries(reference.fields)
    .every(([key, value]) => frame.record[key] === value);
}

async function* streamCaptures(store, receipt) {
  for (const item of receiptCaptures(receipt)) {
    yield* store.streamObject(item, CAPTURE_LIMIT);
  }
}

export async function investigateCase(root, id, screening) {
  const { report, receipt } = await replayCase(root, id);
  const finding = triage(report, screening);
  if (!finding.evidence.length) return { id, ...finding, frames: [] };
  const archive = new ObjectStore(root);
  const frames = await selectFrames(streamCaptures(archive, receipt),
    finding.evidence.map(row => row.offset));
  const verified = finding.evidence.map((reference, index) => {
    const frame = frames[index];
    if (!corresponding(reference, frame)) {
      throw new Error(`frame does not support archived finding at offset ${reference.offset}`);
    }
    return { ...frame, purposes: reference.purposes };
  });
  return { id, ...finding, frames: verified };
}
