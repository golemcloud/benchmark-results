import fs from 'node:fs';
import { replayResults, validateIncomingCollection } from './append-results.mjs';
import { detailVerifier, indexDigest, readState, sourceAncestry, statePath, writeAtomically } from './regression-files.mjs';
import { acceptEvidence, queryState } from './regression-state.mjs';
import { adverseChange, median, observations, TIMING_METHOD } from './regression-observations.mjs';

const json = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const print = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);

function calibrate(files) {
    const evidence = [];
    const cells = new Map();
    for (const file of files) {
        const bytes = fs.readFileSync(file);
        const run = validateIncomingCollection(JSON.parse(bytes));
        const id = run.run_id;
        if (!id || evidence.some((item) => item.id === id) ||
            (evidence.length && evidence[0].commit !== run.source.commitSha)) {
            throw new Error('Calibration expects four distinct runs at the same source commit');
        }
        evidence.push({ id, commit: run.source.commitSha, sha256: indexDigest(bytes) });
        for (const cell of observations(run)) {
            if (cell.status !== 'observed') continue;
            const estimates = cells.get(cell.key) ?? [];
            estimates.push({ kind: cell.kind, value: median(cell.estimates) });
            cells.set(cell.key, estimates);
        }
    }
    const timing = {};
    for (const [key, estimates] of cells) {
        if (estimates.length !== files.length) continue;
        const values = estimates.map(({ value }) => value);
        const kind = estimates[0].kind;
        const extremes = [Math.min(...values), Math.max(...values)];
        if (kind === 'rate') extremes.reverse();
        timing[key] = {
            method: TIMING_METHOD, approved: false,
            band: adverseChange(kind, extremes[1], extremes[0]), estimates: values,
        };
    }
    return { evidence, timing, note: 'Descriptive envelope only. Supply four verified same-toolchain records; never pool compilers.' };
}

function main([command, ...args]) {
    if (command === 'calibrate' && args.length === 4) return print(calibrate(args));
    if (['replay', 'initialize'].includes(command) && args.length === (command === 'replay' ? 3 : 4)) {
        const [index, sourceRepo, settingsFile, expected] = args;
        const settings = json(settingsFile);
        if (command === 'initialize' && (fs.existsSync(statePath(index)) || indexDigest(fs.readFileSync(index)) !== expected)) {
            throw new Error('Expected an uninitialized checkout at the reviewed index digest');
        }
        const state = replayResults(index, settings, sourceAncestry(sourceRepo), command === 'replay');
        if (command === 'replay') return print(state);
        if (state.indexSha256 !== expected) throw new Error('Index changed during initialization');
        fs.writeFileSync(statePath(index), `${JSON.stringify(state)}\n`, { flag: 'wx' });
        return;
    }
    if (command === 'query' && args.length === 5) {
        const [index, sourceRepo, repository, commit, coverage] = args;
        const state = readState(index);
        if (!state) return print({ repository, commit, coverage: 'incomplete', clean: false, reason: 'state-not-initialized' });
        return print(queryState(state, repository, commit, json(coverage), sourceAncestry(sourceRepo), detailVerifier(index)));
    }
    if (command === 'accept' && args.length === 3) {
        const [index, sourceRepo, request] = args;
        const state = readState(index);
        if (!state) throw new Error('Regression state is not initialized');
        const next = acceptEvidence(state, json(request), sourceAncestry(sourceRepo), detailVerifier(index));
        if (next !== state) writeAtomically(statePath(index), `${JSON.stringify(next)}\n`);
        return;
    }
    throw new Error(`Usage:
  calibrate <four saved same-toolchain run collection files>
  replay <index> <source-checkout> <settings.json>
  initialize <index> <source-checkout> <settings.json> <reviewed-index-sha256>
  query <index> <source-checkout> <source-repository> <commit> <coverage.json>
  accept <index> <source-checkout> <operation.json>`);
}

try {
    main(process.argv.slice(2));
} catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
}
