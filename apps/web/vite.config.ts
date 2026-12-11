import tailwindcss from '@tailwindcss/vite'
import { tanstackStart } from '@tanstack/react-start/plugin/vite'
import viteReact from '@vitejs/plugin-react'
import { nitro } from 'nitro/vite'
import { defineConfig } from 'vite'

export default defineConfig({
	server: { port: 3000 },
	// Resolves the "@/*" -> "./src/*" alias from tsconfig.json.
	resolve: { tsconfigPaths: true },
	plugins: [
		tailwindcss(),
		tanstackStart(),
		// react's plugin must come after start's plugin
		viteReact(),
		// The server serves /assets itself; without this a first dashboard load ships ~1.3 MB of raw JS and CSS.
		nitro({
			preset: 'bun',
			compressPublicAssets: true,
			plugins: [
				'./src/server/no-store-missing-assets.ts',
				'./src/server/reset-push.ts',
				'./src/server/seed-admins.ts',
			],
		}),
	],
})
