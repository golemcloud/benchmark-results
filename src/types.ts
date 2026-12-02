export interface BenchmarkSuiteResultCollection {
    runs: BenchmarkSuiteResult[];
}

export interface BenchmarkRunMetadata {
    schema_version: 2;
    harness_version: number;
    suite: string;
    timestamp: string;
    runner?: BenchmarkRunner;
    source?: BenchmarkSource;
    sdk_selection?: SdkSelection;
}

export type Sdk = 'rust' | 'typescript' | 'effect' | 'scala' | 'moonbit' | 'go';

export interface SdkSelection {
    date: string;
    full_matrix: boolean;
    selected: Sdk[];
    rotation: Sdk[];
}

export interface BenchmarkSuiteResult extends BenchmarkRunMetadata {
    environment: string;
    version: string;
    results: BenchmarkResult[];
}

export interface BenchmarkHistoryIndex {
    runs: BenchmarkHistoryRun[];
}

export interface BenchmarkHistoryRun extends BenchmarkRunMetadata {
    file: string;
    results: BenchmarkHistoryResult[];
}

/** Entries join a history series only when their series keys are equal. */
export interface BenchmarkHistoryResult {
    name: string;
    entry_version: number;
    series_key: string;
    results: BenchmarkHistoryRunResult[];
}

export interface BenchmarkHistoryRunResult {
    run_config: RunConfig;
    invalid_reasons?: InvalidReason[];
    duration_results: Record<string, number>;
    non_measurements?: { index: number; results: Record<string, NonMeasurement> }[];
}

export interface BenchmarkRunner {
    id: string;
    label?: string;
}

export interface BenchmarkSource {
    repository?: string;
    commitSha?: string;
    ref?: string;
}

export interface MeasurementEnvironment {
    runner_id: string;
    hardware_fingerprint: string;
    storage_profile: string;
    sockets_enabled: boolean;
}

export interface BenchmarkResult {
    name: string;
    entry_version: number;
    iterations: number;
    series_key: string;
    measurement_environment: MeasurementEnvironment;
    /** Identity fields a run converted from schema 1 never recorded. */
    historical_unavailable?: string[];
    description: string;
    runs: RunConfig[];
    results: BenchmarkRunResult[];
}

export interface RunConfig {
    clusterSize: number;
    size: number;
    length: number;
    disableCompilationCache: boolean;
}

export interface BenchmarkRunResult {
    run_config: RunConfig;
    iteration_results?: IterationResult[];
    invalid_reasons?: InvalidReason[];
    duration_results?: Record<string, DurationResult>;
    count_results?: Record<string, CountResult>;
    failures?: Record<string, FailureResult>;
}

export interface NonMeasurement {
    status: 'n/a' | 'invalid';
    reason: string;
}

export interface IterationResult {
    index: number;
    skipped?: string;
    invalid_reasons?: InvalidReason[];
    duration_samples: Record<string, number[]>;
    count_samples: Record<string, number[]>;
    failures: Record<string, string[]>;
    non_measurements?: Record<string, NonMeasurement>;
}

export type InvalidReason =
    | { kind: 'cap'; cap: string }
    | { kind: 'authentication'; route: string; status: 401 | 403 };

export function isInvalidResult(result: { invalid_reasons?: InvalidReason[] }): boolean {
    return (result.invalid_reasons?.length ?? 0) > 0;
}

export interface FailureResult {
    count: number;
    samples?: string[];
    perIteration?: string[][];
}

export interface DurationResult {
    avg: number;
    min: number;
    max: number;
    median: number;
    p90: number;
    p95: number;
    p99: number;
    all?: number[];
    perIteration?: number[][];
}

export interface CountResult {
    avg: number;
    min: number;
    max: number;
    all?: number[];
    perIteration?: number[][];
}

export type Metric = Exclude<keyof DurationResult, 'all' | 'perIteration'>;
export const MetricKeys = ['avg', 'min', 'max', 'median', 'p90', 'p95', 'p99'];
