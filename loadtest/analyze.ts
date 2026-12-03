// Reads results/samples.jsonl, writes results/summary.json: per query and cell median/p95,
// per query and dimension the exponent and verdict, and before/after speedups with 95% bootstrap CIs.
import { readFileSync, writeFileSync } from 'node:fs'

interface Sample {
	phase: string
	dimension: string
	scale: number
	query: string
	ms?: number
	error?: string
}
const TIMEOUT_MS = 30_000
// p95 budgets Artur set per path: collector calls hit every prompt, the dashboard loads once a minute.
function BUDGET(query: string) {
	if (query.startsWith('job ')) {
		return 1000
	}
	if (query === 'getLiveDashboards') {
		return 300
	}
	if (/^(guard|report|ingest) /.test(query)) {
		return 100
	}
	return 1000
}
const results = new URL('results/', import.meta.url).pathname

const samples = readFileSync(`${results}samples.jsonl`, 'utf-8')
	.split('\n')
	.filter(Boolean)
	.map(line => JSON.parse(line) as Sample)
	.filter(s => s.phase === 'before' || s.phase === 'after')

const quantile = (sorted: number[], q: number) => sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)]
const median = (xs: number[]) =>
	quantile(
		xs.toSorted((a, b) => a - b),
		0.5,
	)

const groups = new Map<string, Sample[]>()
for (const s of samples) {
	const key = `${s.phase}|${s.query}|${s.dimension}|${s.scale}`
	groups.set(key, [...(groups.get(key) ?? []), s])
}

const cells = [...groups].map(([key, list]) => {
	const [phase, query, dimension, scale] = key.split('|')
	const ms = list.flatMap(s => (s.ms === undefined ? [] : [s.ms])).toSorted((a, b) => a - b)
	const timedOut = list.some(s => s.error !== undefined)
	return {
		dimension,
		error: list.find(s => s.error)?.error ?? null,
		median: timedOut ? TIMEOUT_MS : quantile(ms, 0.5),
		ms,
		n: ms.length,
		p95: timedOut ? TIMEOUT_MS : quantile(ms, 0.95),
		phase,
		query,
		scale: Number(scale),
		timedOut,
	}
})

const cellOf = (phase: string, query: string, dimension: string, scale: number) =>
	cells.find(c => c.phase === phase && c.query === query && c.dimension === dimension && c.scale === scale)

// Least-squares slope of log median over log scale; scale 1 is the shared baseline cell.
function exponent(points: { scale: number; median: number }[]) {
	if (points.length < 2) {
		return null
	}
	const xs = points.map(p => Math.log(p.scale))
	const ys = points.map(p => Math.log(p.median))
	const mx = xs.reduce((a, b) => a + b) / xs.length
	const my = ys.reduce((a, b) => a + b) / ys.length
	let num = 0
	let den = 0
	for (let i = 0; i < xs.length; i++) {
		num += (xs[i] - mx) * (ys[i] - my)
		den += (xs[i] - mx) ** 2
	}
	return num / den
}

const queries = [...new Set(cells.map(c => c.query))]
const dimensions = [...new Set(cells.map(c => c.dimension))].filter(d => d !== 'baseline')
const verdicts = []
for (const phase of ['before', 'after']) {
	for (const query of queries) {
		const base = cellOf(phase, query, 'baseline', 1)
		for (const dimension of dimensions) {
			const scaled = cells
				.filter(c => c.phase === phase && c.query === query && c.dimension === dimension)
				.toSorted((a, b) => a.scale - b.scale)
			const points = [...(base ? [base] : []), ...scaled]
			if (points.length === 0) {
				continue
			}
			const k = exponent(points)
			const budget = BUDGET(query)
			const fails = points.some(p => p.timedOut || p.p95 > budget)
			const verdict = fails ? 'fails' : k !== null && k >= 0.5 ? 'at risk' : 'holds'
			const firstFail = points.find(p => p.timedOut || p.p95 > budget)?.scale ?? null
			verdicts.push({ budget, dimension, exponent: k, firstFail, phase, query, verdict })
		}
	}
}

// Speedup = median before / median after, 10 000 bootstrap resamples of both sets.
function bootstrap(before: number[], after: number[]) {
	const draws: number[] = []
	for (let i = 0; i < 10_000; i++) {
		const b = Array.from({ length: before.length }, () => before[Math.floor(Math.random() * before.length)])
		const a = Array.from({ length: after.length }, () => after[Math.floor(Math.random() * after.length)])
		draws.push(median(b) / median(a))
	}
	draws.sort((x, y) => x - y)
	return { hi: quantile(draws, 0.975), lo: quantile(draws, 0.025), point: median(before) / median(after) }
}

const speedups = []
for (const c of cells.filter(x => x.phase === 'before')) {
	const after = cellOf('after', c.query, c.dimension, c.scale)
	if (!after) {
		continue
	}
	const asSamples = (x: typeof c) => (x.timedOut ? [TIMEOUT_MS] : x.ms)
	speedups.push({
		dimension: c.dimension,
		query: c.query,
		scale: c.scale,
		...bootstrap(asSamples(c), asSamples(after)),
	})
}

writeFileSync(
	`${results}summary.json`,
	JSON.stringify({ cells: cells.map(({ ms: _ms, ...rest }) => rest), speedups, verdicts }, null, 1),
)
for (const v of verdicts.filter(x => x.verdict !== 'holds')) {
	console.log(
		`${v.phase}\t${v.verdict}\t${v.query}\t${v.dimension}\tk=${v.exponent?.toFixed(2)}\tfirst fail x${v.firstFail}`,
	)
}
