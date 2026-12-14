import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

export default defineConfig({
	// LT_SRC points the after phase at a worktree's apps/server/src.
	resolve: { alias: { '@': process.env.LT_SRC ?? fileURLToPath(new URL('../apps/server/src', import.meta.url)) } },
	test: {
		environment: 'node',
		include: ['loadtest/bench.test.ts'],
		testTimeout: 3 * 60 * 60 * 1000,
		hookTimeout: 10 * 60 * 1000,
		fileParallelism: false,
	},
})
