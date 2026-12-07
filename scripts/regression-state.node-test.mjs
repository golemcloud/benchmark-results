import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { appendResults, storedRun, validateIncomingCollection, verifiedDetail } from './append-results.mjs';
import { indexDigest, readState, sourceAncestry, statePath } from './regression-files.mjs';
import { observations, TIMING_METHOD } from './regression-observations.mjs';
import { acceptEvidence, newState, queryState, recordRun } from './regression-state.mjs';
import { liveRun } from './test-fixtures.mjs';

const repo = 'golemcloud/golem';
const commit = (digit) => String(digit).repeat(40);
const ancestor = (a, b) => a === b || (a < b && ![a, b].includes(commit(9)));
const fixture = (position, values, revision = 3, day = position) => {
    const run = liveRun({ day, entryVersion: revision });
    run.source.commitSha = commit(position);
    run.results[0].results[0].iteration_results.forEach((iteration, i) => {
        iteration.duration_samples.invocation = Array.isArray(values[i]) ? values[i] : [values[i]];
    });
    return run;
};
const estimate = (run) => observations(run)[0];
const measure = (state, run, file = `run-${run.timestamp}`, graph = ancestor) => recordRun(state, run, file, graph);
const timed = (key, band, seedFile = 'seed', approved = true) => ({ method: TIMING_METHOD, band, seedFile, approved });
const setup = (band, approved = true) => {
    const seed = fixture(1, [100, 100, 100]);
    const { key } = estimate(seed);
    return { key, seed, state: measure(newState({ timing: { [key]: timed(key, band, 'seed', approved) } }), seed, 'seed') };
};
const req = (keys, extra) => [{ runner: 'runner-a', suite: 'CI', keys, ...extra }];

test('interval uses equally weighted iteration medians, not pooled requests', () => {
    const cell = estimate(fixture(1, [[4, 0, 1], [2], [16, 100, 8, 16, 0]]));
    assert.deepEqual(cell.estimates, [1, 2, 16]);
    // Logs in units of log(2): [0,1,4], mean 5/3, standard error sqrt(13)/3.
    const radius = 4.302652729749464 * Math.sqrt(13) / 3;
    assert.ok(Math.abs(cell.lower - 2 ** (5 / 3 - radius)) < 1e-12);
    assert.ok(Math.abs(cell.upper - 2 ** (5 / 3 + radius)) < 1e-10);
});

test('different bands discriminate the same step, and uncertainty does not resolve an open regression', () => {
    for (const [band, expected] of [[0.03, 1], [0.15, 0]]) {
        const { key, state } = setup(band);
        const run = fixture(2, [110, 110, 110]);
        const next = measure(state, run, 'step');
        assert.equal(next.runs.step.opened.length, expected);
        if (!expected) continue;
        const noisy = measure(next, fixture(3, [98, 110, 121]), 'noisy');
        assert.equal(noisy.runs.noisy.cells[key].status, 'inconclusive');
        assert.equal(noisy.series[key].open, next.series[key].open);
    }
    const { state, key } = setup(0.03, false);
    assert.equal(state.runs.seed.cells[key].status, 'unconfigured');
    assert.equal(Object.keys(state.series).length, 0);
    const atBoundary = setup(0.10);
    assert.equal(measure(atBoundary.state, fixture(2, [110, 110, 110]), 'edge').runs.edge.opened.length, 0);
});

test('fixed comparison detects drift, preserves the accepted attribution SHA, and never auto-rebases', () => {
    const { key, state } = setup(0.10);
    let next = state;
    for (const [day, value] of [[2, 104], [3, 108], [4, 112], [5, 112], [6, 112], [7, 112]]) {
        next = measure(next, fixture(day, [value, value, value]));
    }
    const id = next.series[key].open;
    assert.deepEqual(next.regressions[id].range, { after: commit(3), through: commit(4), sameCommit: false });
    assert.equal(Object.keys(next.regressions).length, 1);
    const recovered = measure(next, fixture(8, [99, 99, 99]));
    assert.equal(recovered.regressions[id].resolution.kind, 'fixed');
    assert.ok(Math.abs(recovered.series[key].reference - 100) < 1e-10);
    assert.equal(queryState(recovered, repo, commit(4), req([key]), ancestor).open[0].id, id);
    assert.equal(queryState(recovered, repo, commit(8), req([key]), ancestor).clean, true);
});

test('late ancestor, clean sibling, and same-SHA retry cannot fix; matrix coverage is independent', () => {
    const { key, state } = setup(0.03);
    let next = measure(state, fixture(3, [125, 125, 125]), 'bad');
    const id = next.series[key].open;
    for (const [file, position, day] of [['ancestor', 1, 4], ['sibling', 9, 5], ['retry', 3, 6]]) {
        next = measure(next, fixture(position, [100, 100, 100], 3, day), file);
        assert.equal(next.series[key].open, id);
    }
    const query = queryState(next, repo, commit(3), req([key], { fullMatrix: true }), ancestor);
    assert.equal(query.coverage, 'incomplete');
    assert.equal(query.open[0].id, id);
    const unseen = queryState(next, repo, commit(2), req([key]), ancestor);
    assert.equal(unseen.coverage, 'unmeasured');
    assert.equal(unseen.open[0].id, id);
});

test('explicit scalar rates and exact bytes differ from generic counts and absent exposure', () => {
    const size = (day, value, rate) => {
        const run = fixture(day, [100, 100, 100]);
        for (const iteration of run.results[0].results[0].iteration_results) {
            if (value !== null) iteration.count_samples.component_size = [value];
            iteration.count_samples['rust-agent-throughput-ops-per-sec'] = [rate];
        }
        run.results[0].results[0].count_results = { component_size: { avg: value ?? 0, min: value ?? 0, max: value ?? 0 } };
        return run;
    };
    const first = size(1, 1, 500);
    const firstCells = observations(first);
    const generic = firstCells.find(({ metric }) => metric === 'component_size');
    assert.equal(generic.status, 'observed');
    const exact = JSON.stringify([generic.slot, generic.seriesKey, 'exact']);
    const rate = firstCells.find(({ kind }) => kind === 'rate').key;
    let state = measure(newState({ exact: { [exact]: { unit: 'bytes' } }, timing: { [rate]: timed(rate, 0.1) } }), first, 'seed');
    state = measure(state, size(2, 0, 400), 'shrink');
    assert.equal(state.series[exact].reference, 0);
    assert.ok(state.series[rate].open);
    state = measure(state, size(3, 1, 400), 'grow');
    assert.ok(state.series[exact].open);
    state = measure(state, size(4, null, 500), 'missing');
    assert.equal(state.runs.missing.cells[exact].status, 'incomplete');
    assert.ok(state.series[exact].open);
    assert.equal(state.series[rate].open, undefined);
});

test('new daily counts seed once, compare both directions, and keep zero distinct from missing', () => {
    const counts = (day, counts) => {
        const run = fixture(day, [100, 100, 100]);
        run.results[0].results[0].iteration_results.forEach((iteration, i) => {
            if (counts[i] !== null) iteration.count_samples.retries = [counts[i]];
        });
        return run;
    };
    const seed = counts(2, [4, 5, 6]);
    const { key } = observations(seed).find(({ kind }) => kind === 'count');
    const state = newState({ newSeries: { repository: repo, ref: seed.source.ref, runner: 'runner-a', suite: 'CI',
        after: fixture(1, [100, 100, 100]).timestamp } });
    const feature = counts(2, [80, 80, 80]);
    feature.source.ref = 'refs/heads/feature';
    assert.equal(measure(state, feature, 'feature').series[key], undefined);
    const seeded = measure(state, seed, 'seed');
    assert.equal(seeded.series[key].reference, 5);
    assert.equal(seeded.series[key].initialBand, 0.2);
    assert.equal(measure(seeded, counts(3, [null, 0, 0]), 'partial').runs.partial.cells[key].status, 'incomplete');
    assert.equal(measure(seeded, counts(3, [2, 5, 8]), 'straddle').runs.straddle.cells[key].status, 'inconclusive');
    for (const value of [0, 9]) {
        const next = measure(seeded, counts(3, [value, value, value]), 'changed');
        assert.equal(next.runs.changed.cells[key].status, 'regressed');
        assert.equal(next.series[key].reference, 5);
    }
    const zero = measure(state, counts(2, [0, 0, 0]), 'zero');
    assert.equal(measure(zero, counts(3, [1, 1, 1]), 'first-retry').runs['first-retry'].cells[key].status, 'regressed');
});

test('secondary diagnostics never become series, but their failures still invalidate the run', () => {
    const run = fixture(1, [100, 100, 100]);
    for (const iteration of run.results[0].results[0].iteration_results) {
        iteration.duration_samples['worker-0__secondary'] = [100];
        iteration.count_samples['worker-0-retries__secondary'] = [0];
    }
    const state = newState({ newSeries: { repository: repo, ref: run.source.ref, runner: 'runner-a', suite: 'CI',
        after: '2026-01-01T00:00:00Z' } });
    assert.deepEqual(observations(run).map(({ metric }) => metric), ['invocation']);
    assert.equal(Object.keys(measure(state, run, 'seed').series).length, 1);
    run.results[0].results[0].iteration_results[0].failures = { 'worker-0__secondary': ['status 503'] };
    assert.deepEqual(observations(run).map(({ status }) => status), ['incomplete']);
});

test('batch waiver is atomic, idempotent, establishes a reference and permits declared rollover', () => {
    const addSecond = (run) => {
        const cell = run.results[0].results[0];
        for (const iteration of cell.iteration_results) iteration.duration_samples.other = iteration.duration_samples.invocation;
        return run;
    };
    const seed = addSecond(fixture(1, [100, 100, 100]));
    const keys = observations(seed).map(({ key }) => key);
    const replacement = fixture(4, [130, 130, 130], 4);
    const replacementKey = estimate(replacement).key;
    const settings = {
        timing: Object.fromEntries([...keys.map((key) => [key, timed(key, 0.03)]),
            [replacementKey, timed(replacementKey, 0.03, 'replacement')]]),
        variants: { [replacementKey]: { replaces: keys[0] } },
    };
    const seeded = measure(newState(settings), seed, 'seed');
    const bad = measure(seeded, addSecond(fixture(2, [130, 130, 130])), 'bad');
    assert.equal(measure(newState(settings), replacement, 'replacement').runs.replacement.cells[replacementKey].status, 'unresolved-variant');
    assert.throws(() => measure(bad, replacement, 'replacement'), /open regression/);
    const action = { kind: 'waiver', id: 'w1', actor: 'reviewer', date: '2026-11-08T00:00:00Z', reason: 'Accepted SDK cost',
        targets: keys.map((key) => ({ key, revision: bad.series[key].revision, regression: bad.series[key].open, file: 'bad' })) };
    assert.throws(() => acceptEvidence(bad, { ...action, reason: '  ' }, ancestor), /nonblank reason/);
    assert.throws(() => acceptEvidence(bad, { ...action, targets: [...action.targets, { ...action.targets[1], file: 'missing' }] }, ancestor), /Stale or invalid/);
    assert.ok(keys.every((key) => bad.series[key].open));
    const waived = acceptEvidence(bad, action, ancestor);
    assert.equal(acceptEvidence(waived, action, ancestor), waived);
    assert.throws(() => acceptEvidence(waived, { ...action, reason: 'changed' }, ancestor), /Conflicting operation/);
    const sameLevel = measure(waived, addSecond(fixture(3, [130, 130, 130])), 'same');
    assert.equal(sameLevel.runs.same.opened.length, 0);
    assert.equal(measure(sameLevel, replacement, 'replacement').runs.replacement.cells[replacementKey].status, 'accepted');
    assert.equal(measure(sameLevel, addSecond(fixture(4, [150, 150, 150])), 'step').runs.step.opened.length, 2);
});

test('waiver covers its own episode, not an omitted historical cell or another same-SHA episode', () => {
    const both = (run) => {
        for (const iteration of run.results[0].results[0].iteration_results) iteration.duration_samples.other = [100];
        return run;
    };
    const seed = both(fixture(1, [100, 100, 100]));
    const [key, other] = observations(seed).map(({ key }) => key);
    let state = measure(newState({ timing: { [key]: timed(key, 0.03), [other]: timed(other, 0.03) } }), seed, 'seed');
    state = measure(state, fixture(2, [130, 130, 130]), 'large');
    const omitted = both(fixture(3, [100, 100, 100]));
    for (const iteration of omitted.results[0].results[0].iteration_results) delete iteration.duration_samples.invocation;
    state = measure(state, omitted, 'omitted');
    state = measure(state, both(fixture(4, [120, 120, 120])), 'small');
    const regression = state.series[key].open;
    const waiver = { kind: 'waiver', id: 'w1', actor: 'reviewer', date: '2026-11-08T00:00:00Z', reason: 'Accepted cost',
        targets: [{ key, revision: state.series[key].revision, regression, file: 'small' }] };
    state = acceptEvidence(state, waiver, ancestor);
    const historical = queryState(state, repo, commit(3), req([other]), ancestor);
    assert.equal(historical.coverage, 'complete');
    assert.equal(historical.clean, false);
    assert.equal(historical.open[0].id, regression);
    assert.equal(queryState(state, repo, commit(4), req([key, other]), ancestor).clean, true);
    state = measure(state, fixture(4, [150, 150, 150], 3, 5), 'new-attempt');
    const newer = state.series[key].open;
    assert.notEqual(newer, regression);
    assert.throws(() => acceptEvidence(state, { ...waiver, id: 'w2', targets: [{ ...waiver.targets[0], revision: state.series[key].revision, regression: newer }] }, ancestor), /Not eligible/);
    assert.equal(state.series[key].open, newer);
});

test('a worse same-commit attempt remains blocking in either order with a waiver', () => {
    const otherMetric = (run) => {
        for (const iteration of run.results[0].results[0].iteration_results) iteration.duration_samples.other = [100];
        return run;
    };
    const seed = otherMetric(fixture(1, [100, 100, 100]));
    const [key, other] = observations(seed).map((cell) => cell.key);
    const state = measure(newState({ timing: { [key]: timed(key, 0.03), [other]: timed(other, 0.03) } }), seed, 'seed');
    const first = measure(state, fixture(2, [120, 120, 120]), 'first');
    const waiver = { kind: 'waiver', id: 'w1', actor: 'reviewer', date: '2026-11-08T00:00:00Z', reason: 'Accepted cost',
        targets: [{ key, revision: first.series[key].revision, regression: first.series[key].open, file: 'first' }] };
    const worse = fixture(2, [150, 150, 150], 3, 3);
    const appendFirst = measure(first, worse, 'worse');
    assert.throws(() => acceptEvidence(appendFirst, waiver, ancestor), /Stale/);
    assert.throws(() => acceptEvidence(appendFirst, { ...waiver, targets: [{ ...waiver.targets[0], revision: appendFirst.series[key].revision }] }, ancestor), /does not cover/);
    const waiveFirst = measure(acceptEvidence(first, waiver, ancestor), worse, 'worse');
    assert.equal(acceptEvidence(waiveFirst, waiver, ancestor), waiveFirst);
    const descendant = otherMetric(fixture(3, [100, 100, 100], 3, 4));
    for (const iteration of descendant.results[0].results[0].iteration_results) delete iteration.duration_samples.invocation;
    for (const order of [appendFirst, waiveFirst]) {
        const inherited = queryState(measure(order, descendant, 'descendant'), repo, commit(3), req([other]), ancestor);
        assert.equal(inherited.coverage, 'complete');
        assert.equal(inherited.clean, false);
        assert.equal(inherited.open.length, 1);
    }
});

test('invalid duration retries invalidate coverage; failed throughput is isolated to its own path', () => {
    const { key, state } = setup(0.03);
    const invalid = fixture(1, [100, 100, 100], 3, 2);
    const result = invalid.results[0].results[0];
    delete result.duration_results;
    for (const iteration of result.iteration_results) {
        iteration.duration_samples = { 'rust-rpc-batch-duration': [100] };
        iteration.count_samples = { 'rust-rpc-throughput-ops-per-sec': [290], 'rust-throughput-ops-per-sec': [500] };
        iteration.non_measurements = { invocation: { status: 'invalid', reason: 'timeout' } };
        iteration.failures = { invocation: ['timeout'], 'rust-rpc-remote-invocation': ['timeout'] };
    }
    validateIncomingCollection({ runs: [invalid] });
    assert.equal(queryState(state, repo, commit(1), req([key]), ancestor).clean, true);
    const retry = measure(state, invalid, 'invalid');
    assert.equal(retry.runs.invalid.cells[key].status, 'incomplete');
    assert.equal(queryState(retry, repo, commit(1), req([key]), ancestor).coverage, 'incomplete');
    const statuses = Object.fromEntries(observations(invalid).map(({ metric, status }) => [metric, status]));
    assert.equal(statuses['rust-rpc-throughput-ops-per-sec'], 'incomplete');
    assert.equal(statuses['rust-rpc-batch-duration'], 'incomplete');
    assert.equal(statuses['rust-throughput-ops-per-sec'], 'observed');
});

test('a failed run with retained samples cannot resolve a regression', () => {
    const { key, state } = setup(0.03);
    const bad = measure(state, fixture(2, [120, 120, 120]), 'bad');
    const partial = fixture(3, [100, 100, 100]);
    for (const failure of ['run', 'executor-restart', 'cleanup-delete-worker']) {
        partial.results[0].results[0].iteration_results[2].failures = { [failure]: ['deadline exceeded'] };
        const attempt = measure(bad, partial, 'attempt');
        const cleanup = failure.startsWith('cleanup-');
        assert.equal(attempt.runs.attempt.cells[key].status, cleanup ? 'accepted' : 'incomplete');
        assert.equal(attempt.series[key].open, cleanup ? undefined : bad.series[key].open);
    }
});

test('exact query rejects missing ancestry, split matrices, and conflicting exact values', () => {
    const make = (day, name, bytes) => {
        const run = fixture(day === 1 ? 1 : 2, [100, 100, 100], 3, day);
        run.sdk_selection = { full_matrix: true };
        for (const i of run.results[0].results[0].iteration_results) i.count_samples[name] = [bytes];
        return run;
    };
    const sizeKey = (run, name) => {
        const { slot, seriesKey } = observations(run).find(({ metric }) => metric === name);
        return JSON.stringify([slot, seriesKey, 'exact']);
    };
    const a = sizeKey(make(1, 'a', 100), 'a');
    const b = sizeKey(make(1, 'b', 100), 'b');
    const seeded = measure(newState({ exact: { [a]: { unit: 'bytes' }, [b]: { unit: 'bytes' } } }), make(1, 'a', 100), 'seed');
    const first = measure(seeded, make(2, 'a', 100), 'first');
    assert.equal(queryState(first, repo, commit(2), req([a]), ancestor).clean, true);
    assert.equal(queryState(first, repo, commit(2), req([a]), (x, y) => x === y ? true : null).clean, false);
    const split = measure(first, make(3, 'b', 100), 'split');
    assert.equal(queryState(split, repo, commit(2), req([a, b], { fullMatrix: true }), ancestor).clean, false);
    const conflict = measure(first, make(3, 'a', 99), 'conflict');
    assert.equal(queryState(conflict, repo, commit(2), req([a]), ancestor).clean, false);
});

test('replacement coverage still depends on predecessor evidence', () => {
    const seed = fixture(1, [100, 100, 100]);
    const replacement = fixture(2, [90, 90, 90], 4);
    const old = estimate(seed).key;
    const key = estimate(replacement).key;
    const settings = { timing: { [old]: timed(old, 0.03), [key]: timed(key, 0.03, 'replacement') },
        variants: { [key]: { replaces: old } } };
    const state = measure(measure(newState(settings), seed, 'seed'), replacement, 'replacement');
    const compared = measure(state, fixture(3, [90, 90, 90], 4), 'compared');
    for (const [snapshot, commitToQuery] of [[state, commit(2)], [compared, commit(3)]]) {
        assert.equal(queryState(snapshot, repo, commitToQuery, req([key]), ancestor).clean, true);
        assert.equal(queryState(snapshot, repo, commitToQuery, req([key]), (a, b) => a === commit(1) ? null : ancestor(a, b)).clean, false);
        assert.throws(() => queryState(snapshot, repo, commitToQuery, req([key]), ancestor, ({ file }) => {
            if (file === 'seed') throw new Error('digest mismatch');
        }), /digest mismatch/);
    }
});

test('initialized publication rejects legacy writes and requires source ancestry to advance', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf2-fixture-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const root = path.join(dir, 'source');
    const shallow = path.join(dir, 'shallow');
    fs.mkdirSync(root);
    const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    git(root, 'init');
    const makeCommit = (name) => {
        git(root, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', name);
        return git(root, 'rev-parse', 'HEAD');
    };
    const first = fixture(1, [100, 100, 100]);
    const second = fixture(2, [120, 120, 120]);
    first.source.commitSha = makeCommit('first');
    second.source.commitSha = makeCommit('second');
    git(root, 'clone', '--depth=1', `file://${root}`, shallow);
    const index = path.join(dir, 'index.json');
    const input = path.join(dir, 'run.json');
    const set = (run) => fs.writeFileSync(input, JSON.stringify({ runs: [run] }));
    fs.writeFileSync(index, '{"runs":[]}');
    set(first);
    appendResults(input, index);
    const key = estimate(first).key;
    const seedFile = storedRun(first).history.file;
    const successor = fixture(2, [90, 90, 90], 4);
    successor.source.commitSha = second.source.commitSha;
    const successorKey = estimate(successor).key;
    const settings = {
        timing: { [key]: timed(key, 0.03, seedFile), [successorKey]: timed(successorKey, 0.03, storedRun(successor).history.file) },
        variants: { [successorKey]: { replaces: key } },
    };
    const settingsPath = path.join(dir, 'settings.json');
    fs.writeFileSync(settingsPath, JSON.stringify(settings));
    const cli = fileURLToPath(new URL('./regression-state-cli.mjs', import.meta.url));
    const command = (...args) => execFileSync(process.execPath, [cli, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    const reviewed = command('preview-initialization', index, root, settingsPath);
    const seedPath = path.join(dir, seedFile);
    const seedBytes = fs.readFileSync(seedPath, 'utf8');
    fs.writeFileSync(seedPath, ` ${seedBytes}`);
    assert.throws(() => command('initialize', index, root, settingsPath, indexDigest(reviewed)), /reviewed ledger digest/);
    fs.writeFileSync(seedPath, seedBytes);
    command('initialize', index, root, settingsPath, indexDigest(reviewed));
    const state = readState(index);
    assert.equal(queryState(state, repo, first.source.commitSha, req([key]), sourceAncestry(root)).clean, true);
    assert.equal(queryState(state, repo, first.source.commitSha, req([key]), sourceAncestry(shallow)).coverage, 'incomplete');
    const retry = fixture(1, [150, 150, 150]);
    retry.source.commitSha = first.source.commitSha;
    const retried = measure(state, retry, 'retry', sourceAncestry(root));
    const waiver = { kind: 'waiver', id: 'w1', actor: 'reviewer', date: '2026-11-08T00:00:00Z', reason: 'Accepted cost',
        targets: [{ key, revision: retried.series[key].revision, regression: retried.series[key].open, file: 'retry' }] };
    assert.throws(() => acceptEvidence(retried, waiver, sourceAncestry(shallow)), /Stale or invalid/);
    assert.equal(acceptEvidence(retried, waiver, sourceAncestry(root)).series[key].open, undefined);
    set(second);
    assert.throws(() => appendResults(input, index), /Regression state is initialized/);
    assert.equal(sourceAncestry(shallow)(first.source.commitSha, second.source.commitSha), null);
    const file = storedRun(second).history.file;
    assert.equal(recordRun(state, second, file, sourceAncestry(shallow)).runs[file].cells[key].status, 'off-lineage');
    assert.equal(recordRun(state, second, file, sourceAncestry(shallow)).series[key].tip, first.source.commitSha);
    fs.writeFileSync(seedPath, ` ${seedBytes}`);
    assert.throws(() => appendResults(input, index, root), /evidence digest mismatch/);
    const before = [index, statePath(index)].map((file) => fs.readFileSync(file, 'utf8'));
    set(successor);
    assert.throws(() => appendResults(input, index, root), /evidence digest mismatch/);
    assert.deepEqual([index, statePath(index)].map((file) => fs.readFileSync(file, 'utf8')), before);
    fs.writeFileSync(seedPath, seedBytes);
    set(second);
    const tracked = appendResults(input, index, root);
    assert.equal(tracked.files.length, 4);
    const dispositionPath = path.join(dir, 'regression-runs', path.basename(file));
    const dispositionBytes = fs.readFileSync(dispositionPath, 'utf8');
    fs.writeFileSync(dispositionPath, ` ${dispositionBytes}`);
    assert.throws(() => readState(index), /disposition digest mismatch/);
    fs.writeFileSync(dispositionPath, dispositionBytes);
    assert.ok(readState(index).series[key].open);
    assert.equal(appendResults(input, index, root).status, 'already-present');
    const coverage = path.join(dir, 'coverage.json');
    const request = path.join(dir, 'request.json');
    fs.writeFileSync(coverage, JSON.stringify(req([key])));
    const disposition = readState(index).series[key];
    fs.writeFileSync(request, JSON.stringify({ ...waiver, targets: [{ key, revision: disposition.revision, regression: disposition.open, file }] }));
    const query = () => command('query', index, root, repo, second.source.commitSha, coverage);
    assert.equal(JSON.parse(query()).open.length, 1);
    const evidence = path.join(dir, file);
    const original = fs.readFileSync(evidence, 'utf8');
    const changed = JSON.parse(original);
    for (const iteration of changed.results[0].results[0].iteration_results) iteration.duration_samples.invocation = [140];
    fs.writeFileSync(evidence, JSON.stringify(changed));
    assert.doesNotThrow(() => verifiedDetail(index, storedRun(second).history));
    assert.throws(query, /evidence digest mismatch/);
    assert.throws(() => command('accept', index, root, request), /evidence digest mismatch/);
    fs.writeFileSync(evidence, ` ${original}`);
    assert.throws(() => appendResults(input, index, root), /evidence digest mismatch/);
    fs.writeFileSync(evidence, original);
    command('accept', index, root, request);
    assert.equal(JSON.parse(query()).clean, true);
    const worseRetry = fixture(2, [160, 160, 160], 3, 3);
    worseRetry.source.commitSha = second.source.commitSha;
    worseRetry.run_id = '42-2';
    set(worseRetry);
    assert.equal(appendResults(input, index, root).status, 'appended');
    assert.equal(JSON.parse(query()).clean, false);
    const bytes = fs.readFileSync(index, 'utf8');
    fs.writeFileSync(index, ` ${bytes}`);
    assert.throws(() => appendResults(input, index, root), /state\/index mismatch/);
});
