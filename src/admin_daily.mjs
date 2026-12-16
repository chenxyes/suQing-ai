const DAY = 86_400_000;
const dimensions = ['provider', 'model', 'capability', 'account'];
const dateKey = ms => new Date(ms).toISOString().slice(0, 10);

function bucket(key) {
  return { key, events: 0, tokens: 0, images: 0, errors: 0, costs: new Map(), unpriced: 0, latencies: [] };
}

function add(bucket, row) {
  bucket.events++;
  bucket.tokens += (row.prompt_tokens ?? 0) + (row.completion_tokens ?? 0);
  bucket.images += row.images ?? 0;
  if (row.status !== 'ok') bucket.errors++;
  if (row.latency_ms != null) bucket.latencies.push(row.latency_ms);
  const currency = row.currency?.trim().toUpperCase();
  if (!currency || !Number.isFinite(row.estimated_cost)) {
    bucket.unpriced++;
  } else {
    bucket.costs.set(currency, (bucket.costs.get(currency) ?? 0) + row.estimated_cost);
  }
}

function summarize({ costs, latencies, ...rest }) {
  return {
    ...rest,
    costs: Object.fromEntries(Array.from(costs, ([code, sum]) => [code, Number(sum.toFixed(8))])),
    failure_rate: rest.events ? rest.errors / rest.events : 0,
    p95_latency_ms: latencies[Math.ceil(latencies.length * 0.95) - 1] ?? null,
  };
}

// Group all events in the half-open UTC range. Ordering once in SQLite keeps
// each bucket in nearest-rank percentile order without re-sorting in JS.
export function dailyCost(db, requestedDays, now = Date.now()) {
  const days = [1, 7, 30].includes(Number(requestedDays)) ? Number(requestedDays) : 7;
  const end = (Math.floor(now / DAY) + 1) * DAY;
  const start = end - days * DAY;
  const daily = Array.from({ length: days }, (_, i) => bucket(dateKey(start + i * DAY)));
  const groups = dimensions.map(() => new Map());
  const total = bucket('total');
  const events = db.prepare(`
    SELECT created_at, account_id, provider, model, capability, prompt_tokens,
           completion_tokens, images, status, latency_ms, estimated_cost, currency
    FROM ai_usage_events
    WHERE created_at >= ? AND created_at < ? ORDER BY latency_ms
  `).iterate(start, end);
  for (const row of events) {
    add(total, row);
    add(daily[Math.floor((row.created_at - start) / DAY)], row);
    const account = row.account_id == null ? 'system' : '#' + row.account_id;
    for (const [i, dimension] of dimensions.entries()) {
      const key = dimension === 'account' ? account : row[dimension] || '—';
      const group = groups[i];
      if (!group.has(key)) group.set(key, bucket(key));
      add(group.get(key), row);
    }
  }
  return {
    days, timezone: 'UTC', total: summarize(total), daily: daily.map(summarize),
    groups: Object.fromEntries(dimensions.map((dimension, i) => [
      dimension, Array.from(groups[i].values(), summarize).sort((a, b) => b.events - a.events),
    ])),
  };
}
