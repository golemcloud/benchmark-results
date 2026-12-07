import { CONVERTED_HARNESS_VERSION } from './record.mjs';

export const TIMING_METHOD = 'nominal-log-t95-n3';
export const COUNT_METHOD = 'observed-count-range-n3';

export function median(values) {
    const sorted = [...values].sort((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[middle] : sorted[middle - 1] / 2 + sorted[middle] / 2;
}

/** A conditional within-run interval, not a prediction interval for another CI run. */
export function timingInterval(values) {
    if (values.length !== 3 || !values.every((value) => Number.isFinite(value) && value > 0)) {
        return null;
    }
    const logs = values.map(Math.log);
    const mean = logs.reduce((sum, value) => sum + value, 0) / 3;
    const radius = 4.302652729749464 * Math.sqrt(logs.reduce((sum, x) => sum + (x - mean) ** 2, 0) / 6);
    const lower = Math.exp(mean - radius);
    const upper = Math.exp(mean + radius);
    if (!(lower > 0 && Number.isFinite(upper))) return null;
    return { method: TIMING_METHOD, level: Math.exp(mean), lower, upper };
}

/** Adverse change is positive, regardless of metric direction. */
export function adverseChange(kind, value, reference) {
    if (kind === 'count') return Math.abs(value - reference) / Math.max(1, reference);
    return kind === 'rate' ? 1 - value / reference : value / reference - 1;
}

export function changeBounds(kind, lower, upper, reference) {
    const a = adverseChange(kind, lower, reference);
    const b = adverseChange(kind, upper, reference);
    return [kind === 'count' && lower <= reference && reference <= upper ? 0 : Math.min(a, b), Math.max(a, b)];
}

/** Extract a compact observation per cell from a validated schema-2 detail record. */
export function observations(run, exactSeries = {}, timing = {}) {
    if (run.harness_version === CONVERTED_HARNESS_VERSION) return [];
    const cells = [];
    for (const entry of run.results) {
        for (const result of entry.results) {
            const config = Object.fromEntries(Object.entries(result.run_config).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
            const iterations = result.iteration_results;
            const failures = new Set([
                ...Object.keys(result.failures ?? {}).filter((metric) => result.failures[metric].count > 0),
                ...iterations.flatMap((iteration) => Object.keys(iteration.failures).filter((metric) => iteration.failures[metric].length)),
            ]);
            // Saved records do not distinguish unscoped phase errors from metric failures.
            // Only invocation diagnostics and explicit non-measurements have known local scope.
            const unscopedFailure = [...failures].some((key) => !key.startsWith('cleanup-') &&
                !/(?:^|-)invocation$/.test(key) &&
                !iterations.some((iteration) => iteration.non_measurements?.[key]?.status === 'invalid'));
            const metrics = new Set([
                ...Object.keys(result.duration_results ?? {}),
                ...Object.keys(result.count_results ?? {}),
                ...failures,
                ...iterations.flatMap((iteration) => [
                    ...Object.keys(iteration.duration_samples),
                    ...Object.keys(iteration.count_samples),
                    ...Object.keys(iteration.non_measurements ?? {}),
                ]),
            ]);
            for (const metric of metrics) {
                // Secondary results are per-worker diagnostics; failures above still invalidate the run.
                if (metric.endsWith('__secondary')) continue;
                const slot = JSON.stringify([run.source.repository, run.runner.id, run.suite, entry.name, config, metric]);
                const hasDuration = iterations.some((iteration) => Object.hasOwn(iteration.duration_samples, metric));
                const hasCount = iterations.some((iteration) => Object.hasOwn(iteration.count_samples, metric));
                const exactKey = JSON.stringify([slot, entry.series_key, 'exact']);
                const exact = exactSeries[exactKey];
                const durationKey = JSON.stringify([slot, entry.series_key, 'duration']);
                const kind = exact ? 'exact' : hasDuration || Object.hasOwn(timing, durationKey) ? 'duration'
                    : /(?:^|-)throughput-ops-per-sec$/.test(metric) ? 'rate' : 'count';
                const key = JSON.stringify([slot, entry.series_key, kind]);
                const cell = { key, slot, seriesKey: entry.series_key, entry: entry.name, config, metric, kind };
                const field = kind === 'duration' ? 'duration_samples' : 'count_samples';
                const samples = iterations.map((iteration) => iteration[field][metric]);
                // The throughput producer counts issued calls; aggregate and routed failures use invocation keys.
                const prefix = metric.match(/^(.*?)(?:throughput-ops-per-sec|batch-duration|batch-completions)$/)?.[1];
                const failedBatch = prefix !== undefined && ['', 'local-', 'remote-'].some((route) =>
                    failures.has(`${prefix}${route}invocation`));
                const unavailable = result.invalid_reasons?.length || failures.has(metric) || failedBatch || unscopedFailure ||
                    iterations.some((iteration) => iteration.skipped || iteration.invalid_reasons?.length ||
                        iteration.non_measurements?.[metric]) ||
                    (hasDuration && hasCount) || samples.some((values) => !values?.length);
                if (unavailable) {
                    cells.push({ ...cell, status: 'incomplete' });
                    continue;
                }
                if (kind === 'exact') {
                    const value = samples[0][0];
                    const valid = typeof exact.unit === 'string' && exact.unit &&
                        Number.isSafeInteger(value) && value >= 0 &&
                        samples.every((values) => values.length === 1 && values[0] === value);
                    cells.push(valid ? { ...cell, status: 'observed', level: value, unit: exact.unit }
                        : { ...cell, status: 'incomplete' });
                    continue;
                }
                const estimates = kind === 'duration' || kind === 'count' ? samples.map(median)
                    : samples.map((values) => values.length === 1 ? values[0] : NaN);
                if (kind === 'count') {
                    cells.push(estimates.length === 3 && estimates.every((value) => value >= 0 && value <= Number.MAX_SAFE_INTEGER)
                        ? { ...cell, status: 'observed', method: COUNT_METHOD, estimates, level: median(estimates),
                            lower: Math.min(...estimates), upper: Math.max(...estimates) }
                        : { ...cell, status: 'incomplete' });
                    continue;
                }
                const interval = timingInterval(estimates);
                cells.push(interval ? { ...cell, status: 'observed', ...interval, estimates }
                    : { ...cell, status: 'incomplete' });
            }
        }
    }
    return cells;
}
