const MARKERS = ['picture', 'assist'];

function byId(rows) {
  return new Map(rows.map(row => [row.id, row]));
}

export function sameAssignment(left, right) {
  return left.device === right.device && left.venue === right.venue &&
    left.window.opensMs === right.window.opensMs &&
    left.window.closesMs === right.window.closesMs;
}

function offsetsOf(evidence) {
  const offsets = new Set();
  for (const row of evidence) {
    offsets.add(row.offset);
    for (const offset of row.clockOffsets ?? []) offsets.add(offset);
  }
  return [...offsets].sort((a, b) => a - b);
}

export function markerChanges(before, after, names = MARKERS) {
  const changes = [];
  for (const marker of names) {
    const previous = before[marker];
    const current = after[marker];
    if (previous.state !== current.state || previous.delayMs !== current.delayMs) {
      changes.push({
        marker, before: previous.state, after: current.state,
        beforeDelayMs: previous.delayMs ?? null, afterDelayMs: current.delayMs ?? null,
        beforeOffsets: offsetsOf(previous.evidence),
        afterOffsets: offsetsOf(current.evidence)
      });
    }
  }
  return changes;
}

function interruptions(row) {
  return row.interruptions.map(entry => ({
    ending: entry.state,
    durationMs: entry.durationMs,
    reasonCode: entry.reasonCode,
    offsets: entry.evidence.map(cue => cue.offset)
  }));
}

function matchesInterruption(before, after) {
  return before.ending === after.ending && before.durationMs === after.durationMs &&
    before.reasonCode === after.reasonCode;
}

export function interruptionDifference(before, after) {
  const previous = interruptions(before);
  const current = interruptions(after);
  const changed = previous.length !== current.length ||
    previous.some((entry, index) => !matchesInterruption(entry, current[index]));
  return changed ? { before: previous, after: current } : null;
}

function comparable(before, after) {
  return before.coverage === 'complete' && after.coverage === 'complete' &&
    [before, after].every(row => row.disposition !== 'insufficient' &&
      [row.request, row.picture, row.assist, row.stop].every(subject => subject.state !== 'undetermined'));
}

export function compareReports(before, after) {
  const previous = byId(before.screenings);
  const current = byId(after.screenings);
  const ids = [...new Set([...previous.keys(), ...current.keys()])].sort();
  const screenings = [];
  const totals = { changed: 0, stable: 0, inconclusive: 0, unmatched: 0 };
  for (const id of ids) {
    const left = previous.get(id);
    const right = current.get(id);
    if (!left || !right || !sameAssignment(left, right)) {
      screenings.push({ id, status: 'unmatched', reason: !left ? 'new' : !right ? 'removed' : 'assignment-changed' });
      totals.unmatched++;
      continue;
    }
    const milestones = markerChanges(left, right);
    const signal = interruptionDifference(left, right);
    let status;
    if (!comparable(left, right)) {
      status = 'inconclusive';
    } else {
      status = milestones.length || signal || left.disposition !== right.disposition ||
        left.stop.state !== right.stop.state || left.request.state !== right.request.state ? 'changed' : 'stable';
    }
    screenings.push({
      id, status,
      before: { disposition: left.disposition, coverage: left.coverage, stop: left.stop.state, request: left.request.state },
      after: { disposition: right.disposition, coverage: right.coverage, stop: right.stop.state, request: right.request.state },
      milestones, interruptions: signal
    });
    totals[status]++;
  }
  return { screenings, totals };
}
