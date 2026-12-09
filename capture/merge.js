import { CaptureDecoder } from './decoder.js';

export const MERGED_CAPTURE_LIMIT = 64 * 1024 * 1024;
const SEGMENT_LIMIT = 64 * 1024 * 1024;

// 合并若干采集段为一次逻辑采集：偏移按段序拼接重定基，
// 记录按（设备、启动轮次、设备内序号、偏移）重排，
// 使晚送达的补采帧回到实际发生位置，而不是按送达先后排队。
export async function mergeSegments(segments, { maxBytes = MERGED_CAPTURE_LIMIT } = {}) {
  if (!Array.isArray(segments) || !segments.length) {
    throw new TypeError('expected at least one capture segment');
  }
  const records = [];
  const issues = [];
  let issueCount = 0;
  let byteLength = 0;
  for (const segment of segments) {
    const decoder = new CaptureDecoder({ maxBytes: SEGMENT_LIMIT });
    for await (const chunk of segment) decoder.push(chunk);
    const decoded = decoder.finish();
    for (const issue of decoded.issues) {
      issues.push({ ...issue, offset: issue.offset + byteLength });
    }
    issueCount += decoded.issueCount;
    for (const record of decoded.records) {
      records.push({ ...record, offset: record.offset + byteLength });
    }
    byteLength += decoded.byteLength;
    if (byteLength > maxBytes) throw new RangeError('merged capture exceeds byte limit');
  }
  // 启动轮次按送达序标注：同一设备每出现一个未见过的新启动身份，轮次加一。
  // 跨轮次的补采无法安全归位时，记录会落在送达时的轮次，
  // 由后续分区按冲突保守处理，而不是编造顺序。
  const eras = new Map();
  for (const record of records) {
    let state = eras.get(record.device);
    if (!state) {
      state = { era: 0, boots: new Set() };
      eras.set(record.device, state);
    }
    if (record.kind === 'boot' && record.seq === 0 && !state.boots.has(record.epoch)) {
      if (state.boots.size) state.era++;
      state.boots.add(record.epoch);
    }
    record.era = state.era;
  }
  records.sort((a, b) =>
    a.device - b.device || a.era - b.era || a.seq - b.seq || a.offset - b.offset);
  for (const record of records) delete record.era;
  return { records, issues, issueCount, byteLength };
}
