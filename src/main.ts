// Main entry point for the benchmark results visualization app

import './style.css';
import { marked } from 'marked';
import sanitizeHtml from 'sanitize-html';
import { Chart } from 'chart.js/auto';
import 'chartjs-adapter-date-fns';
import {
    BenchmarkHistoryIndex,
    BenchmarkHistoryRun,
    BenchmarkSuiteResult,
    BenchmarkResult,
    BenchmarkRunResult,
    isInvalidResult,
    type Metric,
} from './types';
import {
    findLargestConfig,
    getCommitUrl,
    getLatestRun,
    getRunnerId,
    getRunnerLabel,
    getRunnerOptions,
    getRunsForRunnerAndSuite,
    getSourceDisplay,
    isMetric,
    requireSchemaTwo,
    fromLogarithmicTimelinePosition,
    toLogarithmicTimelinePosition,
} from './utils';

let typedData: BenchmarkHistoryIndex;
const charts: Record<string, Chart> = {};
let selectedSuite: string;
let selectedRunnerId: string;
let lastRun: BenchmarkSuiteResult;
type ViewMode = 'historical' | 'last-run';
let viewMode: ViewMode = 'historical';
type TimelineScale = 'logarithmic' | 'linear';
let timelineScale: TimelineScale = 'logarithmic';
const CHART_COLORS = [
    'blue',
    'red',
    'green',
    'orange',
    'purple',
    'brown',
    'pink',
    'gray',
    'olive',
    'cyan',
];

/** Palette colors first, then distinct hues, so many series never share a color. */
function chartColor(index: number): string {
    if (index < CHART_COLORS.length) return CHART_COLORS[index];
    return `hsl(${Math.round((index * 137.508) % 360)}, 70%, 40%)`;
}
const DATA_BASE_URL = `${import.meta.env.BASE_URL}data/`;

async function fetchJson<T>(path: string): Promise<T> {
    const response = await fetch(`${DATA_BASE_URL}${path}`);
    if (!response.ok) {
        throw new Error(`Failed to load benchmark data (${response.status})`);
    }
    return response.json() as Promise<T>;
}

interface PublishedRegression {
    entry: string;
    metric: string;
    config: Record<string, unknown>;
    opened: { repository: string; file: string };
    range: { after: string; through: string; sameCommit: boolean };
    resolution?: { kind: 'fixed' | 'waived'; reason?: string; date?: string; level?: number };
}

/** Render published state separately so its absence does not hide benchmark results. */
async function renderRegressionReport() {
    const target = document.querySelector<HTMLDivElement>('#regression-list')!;
    try {
        const state = await fetchJson<{
            version: number;
            regressions: Record<string, PublishedRegression>;
        }>('regression-state.json');
        if (state.version !== 1) throw new Error('Unexpected regression state');
        const list = document.createElement('ul');
        const regressions = Object.values(state.regressions).reverse();
        for (const item of regressions) {
            const row = document.createElement('li');
            const status = item.resolution
                ? item.resolution.kind === 'waived'
                    ? 'Waived'
                    : 'Fixed'
                : 'Open';
            const label = document.createElement('strong');
            label.textContent = `${status}: ${item.entry} · ${item.metric}`;
            const range = item.range.sameCommit
                ? `conflicting observations at ${item.range.through.slice(0, 12)}`
                : `(${item.range.after.slice(0, 12)}, ${item.range.through.slice(0, 12)}]`;
            const scope = Object.entries(item.config)
                .map(([key, value]) => `${key}=${String(value)}`)
                .join(', ');
            row.append(label, ` — ${scope}; ${range}. `);
            if (item.resolution?.kind === 'waived') {
                row.append(
                    `${item.resolution.reason} (${item.resolution.date}; accepted level ${item.resolution.level}). `
                );
            }
            if (/^runs\/[0-9a-f]{24}\.json$/.test(item.opened.file)) {
                const link = document.createElement('a');
                link.href = `${DATA_BASE_URL}${item.opened.file}`;
                link.textContent = 'Run evidence';
                row.append(link);
            }
            list.append(row);
        }
        if (list.childElementCount) target.replaceChildren(list);
        else target.textContent = 'No regressions recorded.';
    } catch {
        target.textContent = 'Regression state is not available.';
    }
}

/** Keep optimisation outcomes separate from waivers that change a reference. */
async function renderOptimisationCandidates() {
    const target = document.querySelector<HTMLDivElement>('#optimisation-list')!;
    try {
        const candidates = await fetchJson<
            { title: string; outcome: string; reason: string; evidence: string }[]
        >('optimisation-candidates.json');
        const list = document.createElement('ul');
        for (const candidate of candidates) {
            const row = document.createElement('li');
            row.textContent = `${candidate.title} — ${candidate.outcome}: ${candidate.reason} `;
            if (/^https:\/\//.test(candidate.evidence)) {
                const link = document.createElement('a');
                link.href = candidate.evidence;
                link.textContent = 'Evidence';
                row.append(link);
            }
            list.append(row);
        }
        if (list.childElementCount) target.replaceChildren(list);
        else target.textContent = 'No optimisation candidates recorded.';
    } catch {
        target.textContent = 'Optimisation candidates are not available.';
    }
}

async function loadRun(run: BenchmarkHistoryRun): Promise<BenchmarkSuiteResult> {
    const result = await fetchJson<BenchmarkSuiteResult>(run.file);
    requireSchemaTwo(result);
    return result;
}

function renderTable(
    key: string,
    results: BenchmarkRunResult[],
    benchmarkName: string
): HTMLElement {
    const table = document.createElement('table');
    table.className = 'benchmark-table';
    table.id = `table-${benchmarkName.replace(/\s+/g, '-')}-${key}`;
    table.setAttribute('data-benchmark', benchmarkName);
    table.setAttribute('data-key', key);

    const thead = document.createElement('thead');
    const tr = document.createElement('tr');
    const headers = [
        'Cluster Size',
        'Size',
        'Length',
        'Avg',
        'Min',
        'Max',
        'Median',
        'P90',
        'P95',
        'P99',
    ];
    headers.forEach((header, index) => {
        const th = document.createElement('th');
        if (index >= 3) {
            th.setAttribute('data-metric', header.toLowerCase());
        }
        th.textContent = header;
        tr.appendChild(th);
    });
    thead.appendChild(tr);
    table.appendChild(thead);

    const tbody = document.createElement('tbody');
    results
        .filter((r) => !isInvalidResult(r) && r.duration_results?.[key])
        .forEach((runResult) => {
            const tr = document.createElement('tr');
            const config = runResult.run_config;
            const durationResult = runResult.duration_results![key];
            [
                config.clusterSize,
                config.size,
                config.length,
                durationResult.avg,
                durationResult.min,
                durationResult.max,
                durationResult.median,
                durationResult.p90,
                durationResult.p95,
                durationResult.p99,
            ].forEach((value) => {
                const td = document.createElement('td');
                td.textContent = typeof value === 'number' ? value.toFixed(2) : String(value);
                tr.appendChild(td);
            });
            tbody.appendChild(tr);
        });
    table.appendChild(tbody);

    return table;
}

function renderBenchmark(benchmark: BenchmarkResult): HTMLElement {
    const section = document.createElement('section');
    section.className = 'benchmark';

    const h3 = document.createElement('h3');
    h3.textContent = benchmark.name;
    section.appendChild(h3);

    for (const result of benchmark.results.filter(isInvalidResult)) {
        const warning = document.createElement('p');
        warning.setAttribute('role', 'status');
        const reasons = result.invalid_reasons!.map((reason) =>
            reason.kind === 'cap'
                ? `cap exhausted: ${reason.cap}`
                : `authentication refused for ${reason.route} (HTTP ${reason.status})`
        );
        warning.textContent = `INVALID (size ${result.run_config.size}, length ${result.run_config.length}, cluster ${result.run_config.clusterSize}): ${reasons.join('; ')}. Excluded from performance tables and charts.`;
        section.appendChild(warning);
    }

    const failures = benchmark.results.reduce(
        (sum, result) =>
            sum +
            Object.values(result.failures ?? {}).reduce(
                (count, failure) => count + failure.count,
                0
            ),
        0
    );
    if (failures > 0) {
        const warning = document.createElement('p');
        warning.setAttribute('role', 'status');
        warning.textContent = `${failures} failed attempts recorded. Missing measurements are not plotted.`;
        section.appendChild(warning);
    }

    const unavailable = benchmark.results.flatMap((result) =>
        (result.iteration_results ?? []).flatMap((iteration) =>
            Object.entries(iteration.non_measurements ?? {}).map(([key, status]) => ({
                config: result.run_config,
                iteration: iteration.index + 1,
                key,
                ...status,
            }))
        )
    );
    if (unavailable.length > 0) {
        const table = document.createElement('table');
        const caption = table.createCaption();
        caption.textContent = 'Non-measurements (not plotted as durations)';
        const header = table.createTHead().insertRow();
        for (const label of ['Configuration', 'Iteration', 'Measurement', 'Status', 'Reason']) {
            const cell = document.createElement('th');
            cell.textContent = label;
            header.appendChild(cell);
        }
        const body = table.createTBody();
        for (const result of unavailable) {
            const row = body.insertRow();
            for (const value of [
                JSON.stringify(result.config),
                result.iteration,
                result.key,
                result.status,
                result.reason,
            ]) {
                row.insertCell().textContent = String(value);
            }
        }
        section.appendChild(table);
    }

    if (viewMode === 'historical') {
        const historicalContainer = document.createElement('div');
        historicalContainer.className = 'chart-container';
        const historicalCanvas = document.createElement('canvas');
        historicalCanvas.id = `historical-chart-${benchmark.name.replace(/\s+/g, '-')}`;
        historicalCanvas.className = 'historical-chart';
        historicalCanvas.setAttribute('data-benchmark', benchmark.name);
        historicalContainer.appendChild(historicalCanvas);
        section.appendChild(historicalContainer);

        return section;
    }

    const descDiv = document.createElement('div');
    descDiv.className = 'description';
    descDiv.innerHTML = sanitizeHtml(marked.parse(benchmark.description));
    section.appendChild(descDiv);

    // Collect all unique duration keys
    const allKeys = new Set<string>();
    benchmark.results.forEach((runResult) => {
        Object.keys(runResult.duration_results ?? {}).forEach((key) => allKeys.add(key));
    });

    allKeys.forEach((key) => {
        const hasData = benchmark.results.some(
            (r) => !isInvalidResult(r) && r.duration_results?.[key]
        );
        if (!hasData) return;

        const h4 = document.createElement('h4');
        h4.textContent = `Duration Results for: ${key}`;
        section.appendChild(h4);

        const table = renderTable(key, benchmark.results, benchmark.name);
        section.appendChild(table);
    });

    // Add chart
    const chartContainer = document.createElement('div');
    chartContainer.className = 'chart-container';
    const chartCanvas = document.createElement('canvas');
    chartCanvas.id = `chart-${benchmark.name.replace(/\s+/g, '-')}`;
    chartCanvas.className = 'chart';
    chartCanvas.setAttribute('data-benchmark', benchmark.name);
    chartContainer.appendChild(chartCanvas);
    section.appendChild(chartContainer);

    return section;
}

function destroyCharts() {
    Object.values(charts).forEach((chart) => chart.destroy());
    Object.keys(charts).forEach((key) => delete charts[key]);
}

function renderResults() {
    const app = document.querySelector<HTMLDivElement>('#app')!;
    app.innerHTML = ''; // Clear app

    const topHeader = document.createElement('header');
    topHeader.className = 'top-header';

    const h1 = document.createElement('h1');
    h1.textContent = 'Benchmark Results';
    topHeader.appendChild(h1);

    const runnerControls = document.createElement('div');
    runnerControls.className = 'runner-controls';
    const runnerLabel = document.createElement('label');
    runnerLabel.htmlFor = 'runner-select';
    runnerLabel.textContent = 'Runner: ';
    const runnerSelect = document.createElement('select');
    runnerSelect.id = 'runner-select';
    getRunnerOptions(typedData.runs, selectedSuite).forEach((runner) => {
        const option = document.createElement('option');
        option.value = runner.id;
        option.textContent = runner.label;
        option.selected = runner.id === selectedRunnerId;
        runnerSelect.appendChild(option);
    });
    runnerSelect.addEventListener('change', async () => {
        selectedRunnerId = runnerSelect.value;
        const latestRun = getLatestRun(typedData.runs, selectedRunnerId, selectedSuite) as
            | BenchmarkHistoryRun
            | undefined;
        if (!latestRun) return;
        runnerSelect.disabled = true;
        lastRun = await loadRun(latestRun);
        destroyCharts();
        renderResults();
        setupTableInteractivity();
    });
    runnerLabel.appendChild(runnerSelect);
    runnerControls.appendChild(runnerLabel);
    topHeader.appendChild(runnerControls);

    const viewSwitch = document.createElement('nav');
    viewSwitch.className = 'view-switch';
    viewSwitch.setAttribute('aria-label', 'Benchmark view');
    const views: Array<{ mode: ViewMode; label: string }> = [
        { mode: 'historical', label: 'Historical' },
        { mode: 'last-run', label: 'Last run' },
    ];
    views.forEach(({ mode, label }) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = label;
        button.classList.toggle('active', viewMode === mode);
        button.setAttribute('aria-pressed', String(viewMode === mode));
        button.addEventListener('click', () => {
            if (viewMode === mode) return;
            viewMode = mode;
            destroyCharts();
            window.scrollTo({ top: 0 });
            renderResults();
            setupTableInteractivity();
        });
        viewSwitch.appendChild(button);
    });
    topHeader.appendChild(viewSwitch);

    if (viewMode === 'historical') {
        const timelineControls = document.createElement('div');
        timelineControls.className = 'timeline-controls';
        const timelineLabel = document.createElement('span');
        timelineLabel.textContent = 'Timeline:';
        timelineControls.appendChild(timelineLabel);

        const timelineSwitch = document.createElement('div');
        timelineSwitch.className = 'timeline-switch';
        timelineSwitch.setAttribute('role', 'group');
        timelineSwitch.setAttribute('aria-label', 'Historical timeline scale');
        const timelineScales: Array<{ scale: TimelineScale; label: string }> = [
            { scale: 'logarithmic', label: 'Log' },
            { scale: 'linear', label: 'Linear' },
        ];
        timelineScales.forEach(({ scale, label }) => {
            const button = document.createElement('button');
            button.type = 'button';
            button.textContent = label;
            button.classList.toggle('active', timelineScale === scale);
            button.setAttribute('aria-pressed', String(timelineScale === scale));
            button.addEventListener('click', () => {
                if (timelineScale === scale) return;
                timelineScale = scale;
                destroyCharts();
                renderResults();
                setupTableInteractivity();
            });
            timelineSwitch.appendChild(button);
        });
        timelineControls.appendChild(timelineSwitch);
        topHeader.appendChild(timelineControls);
    }

    app.appendChild(topHeader);

    if (viewMode === 'last-run') {
        const header = document.createElement('div');
        header.className = 'run-header';

        const h2 = document.createElement('h2');
        h2.textContent = lastRun.suite;
        header.appendChild(h2);

        const pVersion = document.createElement('p');
        const strongVersion = document.createElement('strong');
        strongVersion.textContent = 'Version: ';
        pVersion.appendChild(strongVersion);
        pVersion.appendChild(document.createTextNode(lastRun.version));
        header.appendChild(pVersion);

        const pTimestamp = document.createElement('p');
        const strongTimestamp = document.createElement('strong');
        strongTimestamp.textContent = 'Timestamp: ';
        pTimestamp.appendChild(strongTimestamp);
        pTimestamp.appendChild(
            document.createTextNode(new Date(lastRun.timestamp).toLocaleString())
        );
        header.appendChild(pTimestamp);

        const pRunner = document.createElement('p');
        const strongRunner = document.createElement('strong');
        strongRunner.textContent = 'Runner: ';
        pRunner.appendChild(strongRunner);
        pRunner.appendChild(document.createTextNode(getRunnerLabel(lastRun)));
        header.appendChild(pRunner);

        if (lastRun.source) {
            const pSource = document.createElement('p');
            const strongSource = document.createElement('strong');
            strongSource.textContent = 'Source: ';
            pSource.appendChild(strongSource);

            const sourceDisplay = getSourceDisplay(lastRun)!;
            const commitUrl = getCommitUrl(lastRun);
            if (commitUrl) {
                const link = document.createElement('a');
                link.href = commitUrl;
                link.textContent = sourceDisplay.label;
                pSource.appendChild(link);
            } else {
                pSource.appendChild(document.createTextNode(sourceDisplay.label));
            }
            if (sourceDisplay.ref) {
                pSource.appendChild(document.createTextNode(` (${sourceDisplay.ref})`));
            }
            header.appendChild(pSource);
        }

        const pre = document.createElement('pre');
        pre.textContent = lastRun.environment;
        header.appendChild(pre);

        app.appendChild(header);
    }

    lastRun.results.forEach((benchmark) => {
        const benchmarkElement = renderBenchmark(benchmark);
        app.appendChild(benchmarkElement);
    });
}

async function init() {
    try {
        typedData = await fetchJson<BenchmarkHistoryIndex>('index.json');
        typedData.runs.forEach(requireSchemaTwo);
        const initialRun = typedData.runs[typedData.runs.length - 1];
        if (!initialRun) throw new Error('No benchmark runs are available');
        selectedSuite = initialRun.suite;
        selectedRunnerId = getRunnerId(initialRun);
        lastRun = await loadRun(initialRun);
        renderResults();
        setupTableInteractivity();
    } catch (error) {
        const app = document.querySelector<HTMLDivElement>('#app')!;
        app.textContent = error instanceof Error ? error.message : String(error);
    }
}

function getHistoricalChartData(benchmarkName: string) {
    const benchmark = lastRun.results.find((b) => b.name === benchmarkName);
    if (!benchmark || !benchmark.results.length) return { datasets: [], latestTimestamp: 0 };

    // Find the config with largest parameters
    const largestConfig = findLargestConfig(benchmark.results);

    const comparableRuns = getRunsForRunnerAndSuite(
        typedData.runs,
        selectedRunnerId,
        lastRun.suite
    ) as BenchmarkHistoryRun[];
    const configIdentity = (config: object) =>
        JSON.stringify(Object.entries(config).sort(([a], [b]) => a.localeCompare(b)));
    const selectedConfig = configIdentity(largestConfig.run_config);
    const keys = [
        ...new Set(
            comparableRuns.flatMap((run) =>
                run.results
                    .filter((entry) => entry.name === benchmarkName)
                    .flatMap((entry) => entry.results)
                    .filter(
                        (result) =>
                            !isInvalidResult(result) &&
                            configIdentity(result.run_config) === selectedConfig
                    )
                    .flatMap((result) => Object.keys(result.duration_results ?? {}))
            )
        ),
    ];
    const latestTimestamp = Math.max(
        ...comparableRuns.map((run) => new Date(run.timestamp).getTime())
    );
    // Collect data for all duration keys in the largest config
    const series = [
        ...new Set(
            comparableRuns.flatMap((run) =>
                run.results
                    .filter((entry) => entry.name === benchmarkName)
                    .map((entry) => entry.series_key)
            )
        ),
    ];
    const datasets = keys.flatMap((key, metricIndex) =>
        series.map((seriesKey, seriesIndex) => {
            const index = metricIndex * series.length + seriesIndex;
            const data = comparableRuns
                .map((run) => {
                    const bench = run.results.find(
                        (b) => b.name === benchmarkName && b.series_key === seriesKey
                    );
                    if (!bench) return null;
                    const result = bench.results.find(
                        (r) => configIdentity(r.run_config) === selectedConfig
                    );
                    if (
                        !result ||
                        isInvalidResult(result) ||
                        result.duration_results?.[key] === undefined
                    ) {
                        return null;
                    } else {
                        const timestamp = new Date(run.timestamp).getTime();
                        return {
                            x:
                                timelineScale === 'logarithmic'
                                    ? toLogarithmicTimelinePosition(timestamp, latestTimestamp)
                                    : timestamp,
                            y: result.duration_results[key],
                        };
                    }
                })
                .filter((p) => p !== null);

            return {
                label: `${key} [${seriesKey.slice(0, 8)}] (Size: ${largestConfig.run_config.size}, Length: ${largestConfig.run_config.length})`,
                data,
                borderColor: chartColor(index),
                fill: false,
            };
        })
    );

    return { datasets, latestTimestamp };
}

function getChartData(benchmarkName: string, metric: Metric) {
    const benchmark = lastRun.results.find((b) => b.name === benchmarkName);
    if (!benchmark) return { datasets: [] };

    // Collect all unique keys
    const allKeys = new Set<string>();
    benchmark.results.forEach((runResult) => {
        Object.keys(runResult.duration_results ?? {}).forEach((key) => allKeys.add(key));
    });

    const datasets: Array<{
        label: string;
        data: Array<{ x: number; y: number }>;
        borderColor: string;
        fill: boolean;
    }> = [];
    let colorIndex = 0;

    allKeys.forEach((key) => {
        const hasData = benchmark.results.some(
            (r) => !isInvalidResult(r) && r.duration_results?.[key]
        );
        if (!hasData) return;

        // Group by clusterSize and length for this key
        const groups: Record<
            string,
            {
                clusterSize: number;
                length: number;
                points: { size: number; value: number }[];
            }
        > = {};
        benchmark.results
            .filter((r) => !isInvalidResult(r) && r.duration_results?.[key])
            .forEach((r) => {
                const groupKey = `${r.run_config.clusterSize}-${r.run_config.length}`;
                if (!groups[groupKey]) {
                    groups[groupKey] = {
                        clusterSize: r.run_config.clusterSize,
                        length: r.run_config.length,
                        points: [],
                    };
                }
                groups[groupKey].points.push({
                    size: r.run_config.size,
                    value: r.duration_results![key][metric],
                });
            });

        // Create datasets for this key
        Object.values(groups).forEach((group) => {
            const sortedPoints = group.points.sort((a, b) => a.size - b.size);
            datasets.push({
                label: `${key} - Cluster: ${group.clusterSize}, Length: ${group.length} (${metric.toUpperCase()})`,
                data: sortedPoints.map((p) => ({ x: p.size, y: p.value })),
                borderColor: chartColor(colorIndex),
                fill: false,
            });
            colorIndex++;
        });
    });

    return { datasets };
}

function setupTableInteractivity() {
    const canvases = document.querySelectorAll('.chart');
    canvases.forEach((canvas) => {
        const benchmarkName = canvas.getAttribute('data-benchmark')!;
        const chartId = canvas.id;
        const { datasets } = getChartData(benchmarkName, 'median');
        charts[chartId] = new Chart(canvas as HTMLCanvasElement, {
            type: 'line',
            data: {
                datasets,
            },
            options: {
                animation: {
                    duration: 100,
                },
                responsive: true,
                maintainAspectRatio: false,
                scales: {
                    x: { type: 'linear', title: { display: true, text: 'Size' } },
                    y: {
                        beginAtZero: true,
                        title: { display: true, text: 'Duration (ms)' },
                    },
                },
            },
        });
    });

    const tables = document.querySelectorAll('.benchmark-table');
    tables.forEach((table) => {
        const ths = table.querySelectorAll('th[data-metric]');
        ths.forEach((th) => {
            th.addEventListener('click', () => {
                const metric = th.getAttribute('data-metric');
                const benchmarkName = table.getAttribute('data-benchmark')!;

                // Get all tables in the same benchmark
                const benchmarkTables = document.querySelectorAll(
                    `.benchmark-table[data-benchmark="${benchmarkName}"]`
                );

                // Remove previous highlights from all tables in this benchmark
                benchmarkTables.forEach((t) => {
                    t.classList.remove(
                        'selected-metric-avg',
                        'selected-metric-min',
                        'selected-metric-max',
                        'selected-metric-median',
                        'selected-metric-p90',
                        'selected-metric-p95',
                        'selected-metric-p99'
                    );
                });

                // Add highlight to all tables in this benchmark
                if (metric && isMetric(metric)) {
                    benchmarkTables.forEach((t) => {
                        t.classList.add(`selected-metric-${metric}`);
                    });

                    // Update chart for the benchmark
                    const chartId = `chart-${benchmarkName.replace(/\s+/g, '-')}`;
                    const chart = charts[chartId];
                    if (chart) {
                        const { datasets } = getChartData(benchmarkName, metric);
                        chart.data.datasets = datasets;
                        chart.update();
                    }
                }
            });
        });
    });

    // Select Median by default for each table
    tables.forEach((table) => {
        table.classList.add('selected-metric-median');
    });

    // Setup historical charts
    const historicalCanvases = document.querySelectorAll('.historical-chart');
    historicalCanvases.forEach((canvas) => {
        const benchmarkName = canvas.getAttribute('data-benchmark')!;
        const historicalChartId = canvas.id;
        const { datasets, latestTimestamp } = getHistoricalChartData(benchmarkName);
        charts[historicalChartId] = new Chart(canvas as HTMLCanvasElement, {
            type: 'line',
            data: {
                datasets,
            },
            options: {
                animation: {
                    duration: 100,
                },
                responsive: true,
                maintainAspectRatio: false,
                plugins: {
                    tooltip: {
                        callbacks: {
                            title: (items) => {
                                const x = items[0]?.parsed.x;
                                if (typeof x !== 'number') return '';
                                const timestamp =
                                    timelineScale === 'logarithmic'
                                        ? fromLogarithmicTimelinePosition(x, latestTimestamp)
                                        : x;
                                return new Date(timestamp).toLocaleString();
                            },
                        },
                    },
                },
                scales: {
                    x:
                        timelineScale === 'logarithmic'
                            ? {
                                  type: 'logarithmic',
                                  title: { display: true, text: 'Run Timestamp (log)' },
                                  ticks: {
                                      maxTicksLimit: 6,
                                      callback: (value) => {
                                          const timestamp = fromLogarithmicTimelinePosition(
                                              Number(value),
                                              latestTimestamp
                                          );
                                          return new Date(timestamp).toLocaleDateString(undefined, {
                                              month: 'short',
                                              day: 'numeric',
                                              year: 'numeric',
                                          });
                                      },
                                  },
                              }
                            : {
                                  type: 'time',
                                  title: { display: true, text: 'Run Timestamp' },
                                  time: {
                                      unit: 'day',
                                      displayFormats: {
                                          day: 'MMM dd',
                                      },
                                  },
                              },
                    y: {
                        beginAtZero: true,
                        title: { display: true, text: 'Duration (ms)' },
                    },
                },
            },
        });
    });
}

void renderRegressionReport();
void renderOptimisationCandidates();
void init();
