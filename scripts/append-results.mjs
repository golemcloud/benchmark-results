import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { CONVERTED_HARNESS_VERSION, validateHistoryRun, validateRecord } from './record.mjs';
import { detailVerifier, indexDigest, readState, sourceAncestry, statePath, writeAtomically } from './regression-files.mjs';
import { newState, recordRun } from './regression-state.mjs';

function requireString(value, name) {
    if (typeof value !== 'string' || value.trim().length === 0) {
        throw new Error(`${name} must be a non-empty string`);
    }
}

/** Accepts exactly one complete schema-2 run with source provenance. */
export function validateIncomingCollection(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error('input must be an object');
    }
    if (!Array.isArray(value.runs) || value.runs.length !== 1) {
        throw new Error('input.runs must contain exactly one completed suite run');
    }

    const run = validateRecord(value.runs[0]);
    const source = run.source;
    if (source === null || typeof source !== 'object') {
        throw new Error('run.source must be an object');
    }
    requireString(source.repository, 'run.source.repository');
    if (!/^[0-9a-f]{40}$/i.test(source.commitSha)) {
        throw new Error('run.source.commitSha must be a full Git commit SHA');
    }
    requireString(source.ref, 'run.source.ref');
    return run;
}

function runIdentity(run) {
    return `${run.runner.id}\0${run.suite}\0${run.timestamp}`;
}

function historyRun(run, file) {
    return {
        suite: run.suite,
        timestamp: run.timestamp,
        runner: run.runner,
        ...(run.source === undefined ? {} : { source: run.source }),
        ...(run.sdk_selection === undefined ? {} : { sdk_selection: run.sdk_selection }),
        schema_version: run.schema_version,
        harness_version: run.harness_version,
        file,
        results: run.results.map((benchmark) => ({
            name: benchmark.name,
            entry_version: benchmark.entry_version,
            series_key: benchmark.series_key,
            results: benchmark.results.map((result) => ({
                run_config: result.run_config,
                ...(result.invalid_reasons?.length ? { invalid_reasons: result.invalid_reasons } : {}),
                duration_results: Object.fromEntries(
                    Object.entries(result.invalid_reasons?.length ? {} : result.duration_results ?? {})
                        .filter(([, summary]) => Number.isFinite(summary.median))
                        .map(([measurement, summary]) => [measurement, summary.median])
                ),
                ...(result.iteration_results?.some(
                    (iteration) => Object.keys(iteration.non_measurements ?? {}).length > 0
                )
                    ? {
                          non_measurements: result.iteration_results
                              .filter(
                                  (iteration) =>
                                      Object.keys(iteration.non_measurements ?? {}).length > 0
                              )
                              .map((iteration) => ({
                                  index: iteration.index,
                                  results: iteration.non_measurements,
                              })),
                      }
                    : {}),
            })),
        })),
    };
}

/** The detail file keeps the complete record; the index entry is a derived compact view. */
export function storedRun(run) {
    const file = `runs/${crypto.createHash('sha256').update(runIdentity(run)).digest('hex').slice(0, 24)}.json`;
    const detail = structuredClone(run);
    return { detail, history: historyRun(detail, file) };
}

export function serializeIndex(index) {
    return `{"runs":[\n${index.runs.map((run) => JSON.stringify(run)).join(',\n')}\n]}\n`;
}

export function verifiedDetail(indexPath, history) {
    if (!/^runs\/[0-9a-f]{24}\.json$/.test(history.file)) {
        throw new Error('Published run has an invalid detail-file path');
    }
    const bytes = fs.readFileSync(path.join(path.dirname(indexPath), history.file));
    const run = validateIncomingCollection({ runs: [JSON.parse(bytes)] });
    if (!isDeepStrictEqual(run.source, history.source) || run.runner.id !== history.runner.id ||
        run.suite !== history.suite || run.timestamp !== history.timestamp) {
        throw new Error('Published detail record does not match the selected CI run');
    }
    if (!isDeepStrictEqual(storedRun(run).history, history)) {
        throw new Error('Published index measurements do not match the retained detail record');
    }
    return { bytes, run };
}

/** Replay live records in index publication order; converted history remains inspectable, not a seed. */
export function replayResults(indexPath, settings, ancestry, shadow = false) {
    const indexBytes = fs.readFileSync(indexPath);
    const index = JSON.parse(indexBytes);
    let state = newState(settings);
    for (const history of index.runs) {
        validateHistoryRun(history);
        if (history.harness_version === CONVERTED_HARNESS_VERSION) continue;
        const { bytes, run } = verifiedDetail(indexPath, history);
        state = recordRun(state, run, history.file, ancestry, shadow, indexDigest(bytes));
    }
    return { ...state, indexSha256: indexDigest(indexBytes) };
}

export function appendResults(inputPath, indexPath = 'public/data/index.json', sourceRepo) {
    const incoming = JSON.parse(fs.readFileSync(inputPath, 'utf8'));
    const run = validateIncomingCollection(incoming);
    if (run.harness_version === CONVERTED_HARNESS_VERSION) {
        throw new Error('run.harness_version 0 is reserved for converted history');
    }
    const indexBytes = fs.readFileSync(indexPath);
    const state = readState(indexPath, indexBytes);
    if (state && !sourceRepo) throw new Error('Regression state is initialized; use --source-repo');
    if (!state && sourceRepo) throw new Error('Regression state is not initialized');
    const index = JSON.parse(indexBytes);
    if (!Array.isArray(index?.runs)) {
        throw new Error('history index must contain a runs array');
    }
    index.runs.forEach((candidate, position) =>
        validateHistoryRun(candidate, `history index runs[${position}]`)
    );

    const identity = runIdentity(run);
    const { detail, history } = storedRun(run);
    const runPath = path.join(path.dirname(indexPath), history.file);
    const duplicate = index.runs.find((candidate) => runIdentity(candidate) === identity);
    if (duplicate !== undefined) {
        const bytes = fs.existsSync(runPath) ? fs.readFileSync(runPath) : undefined;
        const existingDetail = bytes && JSON.parse(bytes);
        if (
            JSON.stringify(duplicate) !== JSON.stringify(history) ||
            JSON.stringify(existingDetail) !== JSON.stringify(detail)
        ) {
            throw new Error(
                `a different run already exists for ${run.runner.id} at ${run.timestamp}`
            );
        }
        if (state) detailVerifier(indexPath)(state.runs[history.file], bytes);
        return { status: 'already-present', run, files: [indexPath, runPath] };
    }

    index.runs.push(history);
    const nextIndex = serializeIndex(index);
    const nextDetail = `${JSON.stringify(detail)}\n`;
    const next = state && recordRun(state, run, history.file, sourceAncestry(sourceRepo), false, indexDigest(nextDetail), detailVerifier(indexPath));
    const files = [indexPath, runPath];
    writeAtomically(runPath, nextDetail);
    writeAtomically(indexPath, nextIndex);
    if (next) {
        next.indexSha256 = indexDigest(nextIndex);
        files.push(statePath(indexPath));
        writeAtomically(statePath(indexPath), `${JSON.stringify(next)}\n`);
    }
    return { status: 'appended', run, files };
}

function main() {
    const args = process.argv.slice(2);
    const validateOnly = args[0] === '--validate-only';
    const tracked = args[0] === '--source-repo';
    const [inputPath, indexPath, ...extra] = args.slice(validateOnly ? 1 : tracked ? 2 : 0);
    if (!inputPath || extra.length || (validateOnly && indexPath)) {
        throw new Error(
            'usage: npm run append-results -- [--validate-only | --source-repo <checkout>] <run.json> [index.json]'
        );
    }
    if (validateOnly) {
        const run = validateIncomingCollection(JSON.parse(fs.readFileSync(inputPath, 'utf8')));
        if (run.harness_version === CONVERTED_HARNESS_VERSION) {
            throw new Error('run.harness_version 0 is reserved for converted history');
        }
        process.stdout.write(`valid: ${run.runner.id} ${run.suite} ${run.timestamp}\n`);
        return;
    }
    const result = appendResults(inputPath, indexPath, tracked ? args[1] : undefined);
    process.stdout.write(
        `${result.status}: ${result.run.runner.id} ${result.run.suite} ${result.run.timestamp}\n`
    );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    try {
        main();
    } catch (error) {
        process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
        process.exitCode = 1;
    }
}
