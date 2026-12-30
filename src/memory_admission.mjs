/** Shared, IO-free memory admission rules. Management readers deliberately do not use these. */
export function isMemoryRecallable(row) {
  return !!row && (row.memory_status ?? 'active') === 'active'
    && row.memory_origin !== 'synthetic' && row.memory_source !== 'synthetic'
    && Number(row.do_not_mention ?? 0) === 0 && Number(row.recall_blocked ?? 0) === 0;
}

export function memorySourceIds(value) {
  if (value == null) return null; // legacy: provenance unknown
  try {
    const ids = typeof value === 'string' ? JSON.parse(value) : value;
    if (!Array.isArray(ids) || !ids.every(id => Number.isSafeInteger(id) && id > 0)) return false;
    return [...new Set(ids)];
  } catch { return false; }
}

export function isSummary(row) {
  return row.memory_layer === 'summary' || /_summary$/.test(row.memory_type || '');
}

function summaryRange(row) {
  try {
    const { minTurnId, maxTurnId } = typeof row.origin_metadata === 'string'
      ? JSON.parse(row.origin_metadata) : row.origin_metadata;
    if (Number.isSafeInteger(minTurnId) && Number.isSafeInteger(maxTurnId)
      && minTurnId > 0 && maxTurnId >= minTurnId) return { minTurnId, maxTurnId };
  } catch { /* Legacy or malformed metadata needs the revision check. */ }
  return null;
}

export function filterRecallableMemoryRows(rows, {
  hasRevocations = false, summaryHasRevocations = hasRevocations,
  recallRevision = hasRevocations ? 1 : 0, summaryRecallRevision = recallRevision,
  turnIdCutoff = 0, clearTurnIdCutoff = 0, revokedTurnIds = null,
} = {}) {
  const byId = new Map(rows.map(row => [row.id, row]));
  const memo = new Map();
  const visiting = new Set();
  function admitted(row) {
    if (!isMemoryRecallable(row)) return false;
    if (memo.has(row.id)) return memo.get(row.id);
    if (visiting.has(row.id)) return false; // invalid provenance cycle
    const sources = memorySourceIds(row.source_memory_ids);
    const summary = isSummary(row);
    if (sources === false || (sources === null && summary && summaryHasRevocations)) return false;
    if (sources?.length === 0) {
      const range = summary && summaryRange(row);
      if (range) {
        if (range.minTurnId <= Math.max(turnIdCutoff, clearTurnIdCutoff)) return false;
        for (const id of revokedTurnIds || []) if (id >= range.minTurnId && id <= range.maxTurnId) return false;
      } else if (Number(row.source_recall_revision ?? 0) !== summaryRecallRevision) return false;
    }
    visiting.add(row.id);
    const ok = !sources || sources.every(id => {
      const source = byId.get(id);
      return source && source.companion_id === row.companion_id
        && String(source.user_id) === String(row.user_id) && admitted(source);
    });
    visiting.delete(row.id);
    memo.set(row.id, ok);
    return ok;
  }
  return rows.filter(admitted);
}
