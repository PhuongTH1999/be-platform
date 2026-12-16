// Marker statistics of one run. The numbers must match `momo-perf report` (native-widget momo-perf/cli/lib/report.js).

const round1 = value => Math.round(value * 10) / 10;

/** Linear interpolation between closest ranks; `p` is 0..1 and `sorted` is ascending and not empty. */
export function percentile(sorted, p) {
  const pos = (sorted.length - 1) * p;
  const low = Math.floor(pos);
  return sorted[low] + (sorted[Math.ceil(pos)] - sorted[low]) * (pos - low);
}

export function summarise(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  const mean = sorted.reduce((sum, value) => sum + value, 0) / n;
  const deviation = n > 1 ? Math.sqrt(sorted.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (n - 1)) : 0;
  return {
    n, p50: round1(percentile(sorted, 0.5)), p90: round1(percentile(sorted, 0.9)), min: round1(sorted[0]), max: round1(sorted[n - 1]),
    mean: round1(mean), cvPct: mean === 0 ? 0 : round1(deviation / mean * 100)
  };
}

/**
 * One row per (pkg, name). Samples are the `ms` of every end, and for a mark with a numeric attrs.begin the time
 * since the begin/mark with that id in the same package and app process (first mark per start and name).
 * `events` are stored rows in seq order.
 */
export function computeStats(events) {
  const key = (...parts) => JSON.stringify(parts);
  const starts = new Map();
  for (const event of events) {
    if (event.ev !== 'end' && event.event_id != null && event.t != null) starts.set(key(event.pkg, event.event_run, event.event_id), event);
  }
  const groups = new Map();
  const add = (event, value) => {
    const group = key(event.pkg, event.name);
    if (!groups.has(group)) groups.set(group, { pkg: event.pkg, name: event.name, values: [] });
    groups.get(group).values.push(value);
  };
  const counted = new Set();
  for (const event of events) {
    if (event.ev === 'end' && event.ms != null) add(event, event.ms);
    if (event.ev !== 'mark' || event.t == null || !Number.isFinite(event.attrs?.begin)) continue;
    const pair = key(event.pkg, event.event_run, event.attrs.begin, event.name);
    const start = starts.get(key(event.pkg, event.event_run, event.attrs.begin));
    if (!start || counted.has(pair)) continue;
    counted.add(pair);
    add(event, (event.t - start.t) / 1e6);
  }
  return [...groups.values()]
    .sort((a, b) => a.pkg.localeCompare(b.pkg) || a.name.localeCompare(b.name))
    .map(({ pkg, name, values }) => ({ pkg, name, ...summarise(values) }));
}
