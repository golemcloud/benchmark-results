import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { adverseChange, changeBounds, COUNT_METHOD, observations, TIMING_METHOD } from './regression-observations.mjs';

const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sha = (value) => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);

/** The settings identify eligible seeds, approved bands, and declared replacement keys. */
export function newState(settings = {}) {
    return { version: 1, settings, series: {}, regressions: {}, runs: {}, operations: {} };
}

/** True ancestry only: false and unknown can never advance a tracked series. */
export function recordRun(previous, run, file, isAncestor, shadow = false, detailSha256, verify = () => {}) {
    const state = structuredClone(previous);
    if (Object.hasOwn(state.runs, file)) return state;
    const { repository, commitSha: commit } = run.source;
    const source = { repository, commit, file, timestamp: run.timestamp };
    const outcome = {
        ...source, runner: run.runner.id, suite: run.suite,
        detailSha256,
        fullMatrix: run.sdk_selection?.full_matrix === true,
        cells: {}, summary: {}, opened: [],
    };
    const { exact, timing = {}, variants = {}, newSeries } = state.settings;
    const trackNewSeries = newSeries && repository === newSeries.repository && run.source.ref === newSeries.ref &&
        outcome.runner === newSeries.runner && outcome.suite === newSeries.suite &&
        Date.parse(run.timestamp) > Date.parse(newSeries.after);
    const slots = new Set(Object.values(state.series).map(({ slot }) => slot));
    const knownCommit = isAncestor(commit, commit) === true;
    for (const cell of observations(run, exact, timing)) {
        const { key, kind, level, lower, upper, status, method, estimates, ...identity } = cell;
        let series = state.series[key];
        const automaticallyTracked = !timing[key] && kind !== 'exact' && trackNewSeries;
        const automaticBand = automaticallyTracked && status === 'observed'
            ? series?.initialBand ?? Math.ceil(Math.max(0, ...estimates.map((value) => adverseChange(kind, value, level))) * 100) / 100
            : undefined;
        const config = timing[key] ?? (automaticBand === undefined ? undefined : { method, band: automaticBand, approved: true, seedFile: file });
        const band = config?.band;
        const policy = config?.method === (kind === 'count' ? COUNT_METHOD : TIMING_METHOD) && Number.isFinite(band) && band >= 0 &&
            (config.approved === true || shadow);
        const observed = { status, ...(kind === 'exact' ? { level } : { level, lower, upper }) };
        const predecessorKey = variants[key]?.replaces;
        const predecessor = state.series[predecessorKey];
        if (series && knownCommit && (series.tip === commit || isAncestor(series.tip, commit) === true)) {
            series.revision++;
        }
        const record = (status) => {
            outcome.summary[status] = (outcome.summary[status] ?? 0) + 1;
            if (config || series || kind === 'exact') outcome.cells[key] = { ...observed, status };
        };
        if (status !== 'observed') {
            record(status);
            continue;
        }
        if (series?.retiredBy || (!series && slots.has(cell.slot) &&
            !(variants[key]?.parallel === true || predecessor?.slot === cell.slot || (automaticallyTracked && !variants[key])))) {
            record('unresolved-variant');
            continue;
        }
        const replacement = predecessor?.slot === cell.slot;
        if (predecessorKey && !replacement) {
            record('unresolved-variant');
            continue;
        }
        const replacementOnLineage = !replacement || (knownCommit &&
            isAncestor(predecessor.tip, commit) === true && isAncestor(predecessor.referenceSource.commit, commit) === true);
        if (!knownCommit || !replacementOnLineage) {
            record('off-lineage');
            continue;
        }
        if (replacement && predecessor.open) {
            throw new Error(`Cannot replace series ${predecessorKey} with ${key}: open regression ${predecessor.open}`);
        }
        if (kind !== 'exact' && !policy) {
            record('unconfigured');
            continue;
        }
        if (!series) {
            if (kind !== 'exact' && config.seedFile !== file) {
                record('unseeded');
                continue;
            }
            if (replacement) {
                verify(state.runs[predecessor.referenceSource.file]);
                observed.referenceFile = predecessor.referenceSource.file;
                observed.referenceKey = predecessorKey;
            }
            series = state.series[key] = {
                ...identity, key, kind, reference: level, referenceSource: source,
                accepted: source, tip: commit, revision: 1, history: [{ kind: 'seed', level, ...source }],
            };
            if (automaticBand !== undefined) series.initialBand = automaticBand;
            slots.add(cell.slot);
            if (replacement) predecessor.retiredBy = key;
            record('accepted');
            continue;
        }
        const same = commit === series.tip;
        if (!same && isAncestor(series.tip, commit) !== true) {
            record('off-lineage');
            continue;
        }
        const previousLevel = series.reference;
        verify(state.runs[series.referenceSource.file]);
        if (isAncestor(series.referenceSource.commit, commit) !== true) {
            record('off-lineage');
            continue;
        }
        observed.referenceFile = series.referenceSource.file;
        const [best, worst] = changeBounds(kind, lower, upper, previousLevel);
        const adverse = kind === 'exact' ? level > previousLevel : best - band > Number.EPSILON * 8;
        const clean = kind === 'exact' ? level <= previousLevel : worst - band <= Number.EPSILON * 8;
        observed.status = adverse ? 'regressed' : clean ? 'accepted' : 'inconclusive';
        if (kind !== 'exact') Object.assign(observed, { changeRatio: adverseChange(kind, level, previousLevel), band });
        if (adverse && !series.open) {
            const id = digest([key, file]);
            const sameCommit = series.accepted.commit === commit;
            state.regressions[id] = {
                id, key, ...identity, kind, reference: previousLevel, referenceSource: series.referenceSource,
                range: { after: series.accepted.commit, through: commit, sameCommit },
                opened: source, observation: observed,
            };
            series.open = id;
            outcome.opened.push(id);
        }
        if (adverse) observed.regression = series.open;
        if (!same && clean) {
            if (series.open) {
                state.regressions[series.open].resolution = { kind: 'fixed', ...source };
                delete series.open;
            }
            series.accepted = source;
            if (kind === 'exact' && level < previousLevel) {
                series.reference = level;
                series.referenceSource = source;
                series.history.push({ kind: 'improvement', level, ...source });
            }
        }
        if (adverse || clean) series.tip = commit;
        record(observed.status);
    }
    state.runs[file] = outcome;
    return state;
}

/** Apply one reasoned batch using recorded evidence and optimistic target checks. */
export function acceptEvidence(previous, action, isAncestor, verify = () => {}) {
    const { id, kind, reason, date, actor, targets } = action;
    if (!['waiver', 'improvement'].includes(kind) || typeof id !== 'string' || !/^[\w-]{1,128}$/.test(id) ||
        typeof reason !== 'string' || !reason.trim() || typeof actor !== 'string' || !actor.trim() ||
        typeof date !== 'string' || !Number.isFinite(Date.parse(date)) || !Array.isArray(targets) || !targets.length) {
        throw new Error('Expected operation ID, kind, date, actor, nonblank reason and targets');
    }
    const prior = Object.hasOwn(previous.operations, id) && previous.operations[id];
    if (prior) {
        if (!isDeepStrictEqual(prior, action)) throw new Error(`Conflicting operation ${id}`);
        for (const { file } of targets) verify(previous.runs[file]);
        return previous;
    }
    const state = structuredClone(previous);
    const keys = new Set();
    for (const { key, regression, file, revision } of targets) {
        const series = state.series[key];
        const run = state.runs[file];
        const cell = run?.cells[key];
        const open = state.regressions[regression];
        if (!series || series.retiredBy || !run || !cell || keys.has(key) || revision !== series.revision ||
            isAncestor(series.referenceSource.commit, run.commit) !== true ||
            isAncestor(run.commit, series.tip) !== true) {
            throw new Error(`Stale or invalid acceptance evidence for ${key}`);
        }
        verify(run);
        verify(state.runs[series.referenceSource.file]);
        keys.add(key);
        if (kind === 'waiver') {
            if (!open || series.open !== regression || open.key !== key || cell.status !== 'regressed' ||
                cell.regression !== regression || isAncestor(open.opened.commit, run.commit) !== true) {
                throw new Error(`Not eligible waiver evidence for ${key}`);
            }
            for (const attempt of Object.values(state.runs)) {
                const other = attempt.cells[key];
                if (other?.regression !== regression || !exceedsWaiver(series.kind, other, cell.level)) continue;
                verify(attempt);
                if (isAncestor(run.commit, attempt.commit) !== false) {
                    throw new Error(`Waiver does not cover adverse evidence for ${key} in ${attempt.file}`);
                }
            }
            open.resolution = { kind: 'waived', operation: id, reason, actor, date, file, level: cell.level };
            delete series.open;
        } else if (series.open || ['exact', 'count'].includes(series.kind) || cell.status !== 'accepted' || run.commit !== series.tip ||
            adverseChange(series.kind, series.kind === 'rate' ? cell.lower : cell.upper, series.reference) >= 0) {
            throw new Error(`Not eligible improvement evidence for ${key}`);
        }
        const source = { repository: run.repository, commit: run.commit, file, timestamp: run.timestamp };
        series.reference = cell.level;
        series.referenceSource = source;
        series.accepted = source;
        series.revision++;
        series.history.push({ kind, operation: id, level: cell.level, ...source });
    }
    Object.defineProperty(state.operations, id, { value: action, enumerable: true });
    return state;
}

function exceedsWaiver(kind, cell, reference) {
    if (kind === 'exact') return cell.level > reference;
    const [, worst] = changeBounds(kind, cell.lower, cell.upper, reference);
    return cell.level !== reference && worst - cell.band > Number.EPSILON * 8;
}

/** Coverage and blockers are independent; absence of an open regression never proves coverage. */
export function queryState(state, repository, commit, required, isAncestor, verify = () => {}) {
    if (!sha(commit) || typeof repository !== 'string' || !repository || !Array.isArray(required) || !required.length ||
        required.some(({ runner, suite, keys, fullMatrix }) => typeof runner !== 'string' || typeof suite !== 'string' ||
            !Array.isArray(keys) || !keys.length || !keys.every((key) => typeof key === 'string') ||
            (fullMatrix !== undefined && typeof fullMatrix !== 'boolean'))) {
        throw new Error('Expected a source repository, full commit SHA and nonempty coverage requirements');
    }
    const exact = Object.values(state.runs).filter((run) => run.repository === repository && run.commit === commit);
    const qualifyingAttempts = new Set();
    const missing = required.flatMap(({ runner, suite, keys, fullMatrix }) => {
        const runs = exact.filter((run) => run.runner === runner && run.suite === suite);
        for (const run of runs) verify(run);
        const qualifies = (run, key) => {
            let cell = run.cells[key];
            if (!['accepted', 'regressed'].includes(cell?.status)) return false;
            while (cell.referenceFile) {
                const reference = state.runs[cell.referenceFile];
                verify(reference);
                if (!reference || isAncestor(reference.commit, commit) !== true) return false;
                key = cell.referenceKey ?? key;
                cell = reference.cells[key];
                if (!cell) return false;
            }
            return isAncestor(run.commit, commit) === true;
        };
        const candidates = runs.filter((run) => (!fullMatrix || run.fullMatrix) && keys.every((key) => qualifies(run, key)));
        const sameMatrix = candidates.length > 0;
        for (const run of candidates) qualifyingAttempts.add(run.file);
        return keys.filter((key) => {
            const attempts = runs.filter((run) => run.cells[key] || run.fullMatrix === true);
            const statuses = new Set(attempts.map((run) => run.cells[key]?.status));
            const exactValues = state.series[key]?.kind === 'exact'
                ? new Set(attempts.map((run) => run.cells[key]?.level)) : new Set();
            if (!fullMatrix) for (const run of attempts) if (qualifies(run, key)) qualifyingAttempts.add(run.file);
            return (fullMatrix ? !sameMatrix : !attempts.some((run) => qualifies(run, key))) ||
                statuses.size > 1 || exactValues.size > 1;
        }).map((key) => ({ runner, suite, key }));
    });
    let unknown = isAncestor(commit, commit) !== true;
    const ancestry = (from, to) => {
        const result = isAncestor(from, to);
        if (result === null) unknown = true;
        return result === true;
    };
    const open = Object.values(state.regressions).filter((regression) => {
        if (regression.opened.repository !== repository) return false;
        const { after, through, sameCommit } = regression.range;
        const inherited = !!exact.length && ancestry(through, commit);
        const attributed = !sameCommit && ancestry(commit, through) && !ancestry(commit, after);
        if (!inherited && !attributed && commit !== through) return false;
        verify(state.runs[regression.opened.file]);
        verify(state.runs[regression.referenceSource.file]);
        if (regression.resolution?.kind === 'waived') {
            const evidence = state.runs[regression.resolution.file];
            verify(evidence);
            const cells = exact.flatMap((run) => {
                const cell = run.cells[regression.key];
                if (cell?.regression !== regression.id) return [];
                verify(run);
                return [cell];
            });
            // Before the waiver, require exact evidence that the accepted level covers the observation.
            if (!cells.length) return !ancestry(evidence?.commit, commit);
            return cells.some((cell) => exceedsWaiver(regression.kind, cell, regression.resolution.level));
        }
        if (regression.resolution?.kind === 'fixed') verify(state.runs[regression.resolution.file]);
        return !(regression.resolution?.kind === 'fixed' && ancestry(regression.resolution.commit, commit));
    });
    const coverage = !exact.length ? 'unmeasured' : missing.length || unknown ? 'incomplete' : 'complete';
    return { repository, commit, coverage, missing, open, qualifyingAttempts: [...qualifyingAttempts], clean: coverage === 'complete' && !open.length };
}
