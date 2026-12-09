import { interruptionDifference, markerChanges, sameAssignment } from './comparison.js';

const MARKERS = ['request', 'picture', 'assist', 'stop'];

function byId(rows) {
  return new Map(rows.map(row => [row.id, row]));
}

// 阶段签收之间的对照口径：不复核证据是否完备，只如实列出结论变迁，
// 包括从“仍待观察”到“已有结论”的转变，供交接班核对。
export function transitionReports(before, after) {
  const previous = byId(before.screenings);
  const current = byId(after.screenings);
  const ids = [...new Set([...previous.keys(), ...current.keys()])].sort();
  const screenings = [];
  const totals = { changed: 0, stable: 0, unmatched: 0 };
  for (const id of ids) {
    const left = previous.get(id);
    const right = current.get(id);
    if (!left || !right || !sameAssignment(left, right)) {
      screenings.push({
        id, status: 'unmatched',
        reason: !left ? 'new' : !right ? 'removed' : 'assignment-changed'
      });
      totals.unmatched++;
      continue;
    }
    const markers = markerChanges(left, right, MARKERS);
    const interruptions = interruptionDifference(left, right);
    const changed = markers.length > 0 || interruptions !== null ||
      left.disposition !== right.disposition || left.coverage !== right.coverage;
    const status = changed ? 'changed' : 'stable';
    screenings.push({
      id, status,
      before: { disposition: left.disposition, coverage: left.coverage },
      after: { disposition: right.disposition, coverage: right.coverage },
      markers, interruptions
    });
    totals[status]++;
  }
  return { screenings, totals };
}
