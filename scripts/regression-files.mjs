import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const statePath = (indexPath) => path.join(path.dirname(indexPath), 'regression-state.json');
export const indexDigest = (bytes) => createHash('sha256').update(bytes).digest('hex');

function dispositionPath(indexPath, file) {
    if (!/^runs\/[0-9a-f]{24}\.json$/.test(file)) throw new Error(`Invalid disposition path: ${file}`);
    return path.join(path.dirname(indexPath), 'regression-runs', path.basename(file));
}

export function detailVerifier(indexPath) {
    const checked = new Map();
    return (run, bytes) => {
        if (!run || !/^runs\/[0-9a-f]{24}\.json$/.test(run.file)) {
            throw new Error('Missing or invalid retained regression evidence path');
        }
        if (!checked.has(run.file)) {
            checked.set(run.file, indexDigest(bytes ?? fs.readFileSync(path.join(path.dirname(indexPath), run.file))));
        }
        if (checked.get(run.file) !== run.detailSha256) {
            throw new Error(`Retained regression evidence digest mismatch: ${run.file}`);
        }
    };
}

export function readState(indexPath, indexBytes = fs.readFileSync(indexPath)) {
    const file = statePath(indexPath);
    if (!fs.existsSync(file)) return null;
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (state?.version !== 1 || state.indexSha256 !== indexDigest(indexBytes) ||
        ['settings', 'series', 'regressions', 'runs', 'operations'].some((field) =>
            !state[field] || typeof state[field] !== 'object' || Array.isArray(state[field]))) {
        throw new Error('Invalid regression state or state/index mismatch');
    }
    for (const [key, series] of Object.entries(state.series)) {
        const [slot, seriesKey, kind] = JSON.parse(key);
        const [, , , entry, config, metric] = JSON.parse(slot);
        Object.assign(series, { key, slot, seriesKey, kind, entry, config, metric });
    }
    for (const [file, sha256] of Object.entries(state.runs)) {
        const bytes = fs.readFileSync(dispositionPath(indexPath, file));
        if (indexDigest(bytes) !== sha256) throw new Error(`Regression disposition digest mismatch: ${file}`);
        const run = JSON.parse(bytes);
        if (run.file !== file) throw new Error(`Regression disposition path mismatch: ${file}`);
        state.runs[file] = run;
    }
    return state;
}

/** The manifest commits immutable per-run decisions by digest, without copying their cells. */
export function writeState(indexPath, state, newFiles, { initialize = false } = {}) {
    const series = Object.fromEntries(Object.entries(state.series).map(([key, {
        key: _key, slot, seriesKey, kind, entry, config, metric, ...stateFields
    }]) => [key, stateFields]));
    const manifest = { ...state, series, runs: {} };
    const added = [];
    for (const [file, run] of Object.entries(state.runs)) {
        const bytes = `${JSON.stringify(run)}\n`;
        manifest.runs[file] = indexDigest(bytes);
        if (newFiles.has(file)) {
            const target = dispositionPath(indexPath, file);
            writeAtomically(target, bytes);
            added.push(target);
        }
    }
    const file = statePath(indexPath);
    const bytes = `${JSON.stringify(manifest)}\n`;
    if (initialize) fs.writeFileSync(file, bytes, { flag: 'wx' });
    else writeAtomically(file, bytes);
    return [...added, file];
}

export function writeAtomically(filePath, content) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const temporaryPath = path.join(path.dirname(filePath), `.${path.basename(filePath)}.${process.pid}.tmp`);
    try {
        fs.writeFileSync(temporaryPath, content, { flag: 'wx' });
        fs.renameSync(temporaryPath, filePath);
    } finally {
        fs.rmSync(temporaryPath, { force: true });
    }
}

/** False means known unrelated; null means the source checkout cannot answer. */
export function sourceAncestry(repository) {
    const git = (...args) => spawnSync('git', ['-C', repository, ...args], { encoding: 'utf8' });
    const shallow = git('rev-parse', '--is-shallow-repository');
    if (shallow.status !== 0) throw new Error('Expected a source Git checkout');
    const pairs = new Map();
    return (from, to) => {
        if (![from, to].every((sha) => typeof sha === 'string' && /^[0-9a-f]{40}$/.test(sha))) return null;
        const key = `${from}:${to}`;
        if (pairs.has(key)) return pairs.get(key);
        const endpoints = git('cat-file', '-t', from).stdout === 'commit\n' &&
            git('cat-file', '-t', to).stdout === 'commit\n';
        const check = endpoints ? git('merge-base', '--is-ancestor', from, to).status : null;
        const result = check === 0 ? true : check === 1 && shallow.stdout.trim() === 'false' ? false : null;
        pairs.set(key, result);
        return result;
    };
}
