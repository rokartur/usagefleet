import { readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { brotliCompressSync, gzipSync } from 'node:zlib'
import babel from '@rolldown/plugin-babel'
import tailwindcss from '@tailwindcss/vite'
import { tanstackRouter } from '@tanstack/router-plugin/vite'
import viteReact, { reactCompilerPreset } from '@vitejs/plugin-react'
import type { Plugin } from 'vite'
import { defineConfig } from 'vite'

/** The API server (apps/server) in development; the browser only ever talks to Vite. */
const API = 'http://localhost:3001'

export default defineConfig({
	server: {
		// The Dockerfile's dev stage sets HOST=0.0.0.0 so the published port reaches Vite.
		host: process.env.HOST,
		port: 3000,
		proxy: { '/api': API },
	},
	// Resolves the "@/*" -> "./src/*" alias from tsconfig.json.
	resolve: { tsconfigPaths: true },
	plugins: [
		tanstackRouter({ target: 'react', autoCodeSplitting: true, quoteStyle: 'single' }),
		tailwindcss(),
		viteReact(),
		babel({ presets: [reactCompilerPreset()] }),
		precompress(),
	],
})

/** Writes .br and .gz next to every text asset; the API server serves them as-is, so a first
 *  dashboard load does not ship ~1.3 MB of raw JS and CSS. */
function precompress(): Plugin {
	let outDir = ''
	return {
		name: 'precompress',
		apply: 'build',
		configResolved: config => {
			outDir = config.build.outDir
		},
		closeBundle: async () => {
			for (const name of await readdir(outDir, { recursive: true })) {
				const path = join(outDir, name)
				if (!/\.(js|css|html|svg|json)$/.test(name) || (await stat(path)).size < 1024) {
					continue
				}
				const body = await readFile(path)
				await writeFile(`${path}.br`, brotliCompressSync(body))
				await writeFile(`${path}.gz`, gzipSync(body, { level: 9 }))
			}
		},
	}
}
