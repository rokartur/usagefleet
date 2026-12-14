import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from 'vitest'

// A document that cites code which is gone sends the next reader to the wrong place.
// Checked in every .md of the repo: a link target, a `path` in backticks, a `name()`
// and a `path::name`. docs/README.md, "Write a document", says how to cite.

const ROOT = fileURLToPath(new URL('../../..', import.meta.url))
const SKIPPED_DIRS = new Set(['.agents', '.git', 'dist', 'node_modules'])
const FILES = listFiles('')
const DOCS = FILES.filter(file => file.endsWith('.md'))
const read = (file: string) => readFileSync(join(ROOT, file), 'utf-8')
// Test files are left out: this one names symbols that must not exist.
const CODE = FILES.filter(file => /\.tsx?$/.test(file) && !file.includes('.test.'))
const CODE_WORDS = new Set(CODE.flatMap(file => read(file).match(/\w+/g) ?? []))

test('a dead path, call, symbol and link are each reported', () => {
	const text = [
		'`apps/server/src/lib/gone.ts` and `lib/data.ts`',
		'`noSuchFunction()` and `splitByShare()`',
		'`lib/data.ts::NO_SUCH_SYMBOL` and `lib/data.ts::FOLD_KEY`',
		'[gone](gone.md) and [here](usage-math.md#windows)',
		'`~/.claude/projects/x.ts`, `usage/*.ts`, `<site>/api/v1/pool` and `src/routeTree.gen.ts` are not ours to check',
	].join('\n')

	expect(deadReferences('docs/example.md', text)).toStrictEqual([
		'docs/example.md:1: `apps/server/src/lib/gone.ts` is not a path in the repo',
		'docs/example.md:2: `noSuchFunction()` is not in the code',
		'docs/example.md:3: `NO_SUCH_SYMBOL` is not in lib/data.ts',
		'docs/example.md:4: the link to `gone.md` leads nowhere',
	])
})

test('every path, symbol and link the documents cite exists', () => {
	expect(DOCS.flatMap(doc => deadReferences(doc, read(doc)))).toStrictEqual([])
})

function deadReferences(doc: string, text: string) {
	const dead: string[] = []
	for (const [index, line] of text.split('\n').entries()) {
		const where = `${doc}:${index + 1}`
		for (const [, target] of line.matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)/g)) {
			if (!(/^[a-z]+:/.test(target) || existsSync(join(ROOT, dirname(doc), target)))) {
				dead.push(`${where}: the link to \`${target}\` leads nowhere`)
			}
		}
		for (const [, token] of line.matchAll(/`([^`]+)`/g)) {
			const problem = deadToken(token)
			if (problem) {
				dead.push(`${where}: ${problem}`)
			}
		}
	}
	return dead
}

function deadToken(token: string) {
	// A home-dir path, a URL path, a glob, a placeholder, prose, a dependency, a build output.
	if (/[\s*<>${}~]|^\/|^https?:|node_modules|\.gen\./.test(token)) {
		return
	}
	const call = token.match(/^(\w+)\(.*\)$/)
	if (call) {
		return CODE_WORDS.has(call[1]) ? undefined : `\`${token}\` is not in the code`
	}
	const [path, ...symbols] = token.replace(/\/$/, '').split('::')
	if (
		!(
			symbols.length > 0 ||
			/\.(?:css|md|sql|swift|tsx?|yml)$|^(?:\.github|apps|docs|loadtest|packages)\//.test(path)
		)
	) {
		return
	}
	const matches = FILES.filter(file => `/${file}/`.includes(`/${path}/`))
	if (matches.length === 0) {
		return `\`${path}\` is not a path in the repo`
	}
	const missing = symbols.find(symbol => !matches.some(file => new RegExp(`\\b${symbol}\\b`).test(read(file))))
	return missing && `\`${missing}\` is not in ${path}`
}

function listFiles(dir: string): string[] {
	return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap(entry => {
		if (SKIPPED_DIRS.has(entry.name)) {
			return []
		}
		const path = dir ? `${dir}/${entry.name}` : entry.name
		return entry.isDirectory() ? listFiles(path) : [path]
	})
}
