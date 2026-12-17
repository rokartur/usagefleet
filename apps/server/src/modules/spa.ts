import { extname, resolve, sep } from 'node:path'
import { Elysia } from 'elysia'

/** The web client's `vite build` output. Unset in development, where Vite serves it. */
const root = resolve(process.env.WEB_DIST ?? '../web/dist')

const ENCODINGS = [
	['br', '.br'],
	['gzip', '.gz'],
] as const

/** The SPA's files, and index.html for every other GET so client routes deep-link. */
export const spaRoutes = new Elysia()
	.get('/*', ({ request }) => serveSpa(request))
	// Uptime monitors and link checkers send HEAD; Bun drops the body.
	.head('/*', ({ request }) => serveSpa(request))

async function serveSpa(request: Request) {
	const { pathname } = new URL(request.url)
	const path = filePath(pathname)
	if (path && (await Bun.file(path).exists())) {
		return serveFile(request, path, pathname.startsWith('/assets/'))
	}
	// A missing file must not fall through to index.html (a chunk requested mid-deploy would parse
	// HTML as JS), and its 404 must not be cached: Cloudflare and the browser would keep it.
	if (pathname.startsWith('/api/') || extname(pathname) !== '') {
		return new Response('Not found', { status: 404, headers: { 'cache-control': 'no-store' } })
	}
	return new Response(Bun.file(resolve(root, 'index.html')), {
		headers: {
			'cache-control': 'no-cache',
			// The app is never embedded: framed, its revoke and delete buttons could be clicked blind.
			'content-security-policy': "frame-ancestors 'none'",
			'content-type': 'text/html; charset=utf-8',
			'x-content-type-options': 'nosniff',
		},
	})
}

/** The file a request path names under the build, or null: outside it, or not a path at all
 *  (`/%E0%A4%A` is not valid percent-encoding, and decoding it throws). */
export function filePath(pathname: string): string | null {
	try {
		const path = resolve(root, `.${decodeURIComponent(pathname)}`)
		return path.startsWith(root + sep) ? path : null
	} catch {
		return null
	}
}

/** Hashed assets are immutable; the build writes .br and .gz siblings for the big ones. */
async function serveFile(request: Request, path: string, hashed: boolean) {
	const file = Bun.file(path)
	const headers = new Headers({
		'cache-control': hashed ? 'public, max-age=31536000, immutable' : 'public, max-age=3600',
		'content-type': file.type,
		vary: 'accept-encoding',
		'x-content-type-options': 'nosniff',
	})
	// `/index.html` asked for by name is the same app as `/`, and is framed as easily.
	if (file.type.startsWith('text/html')) {
		headers.set('content-security-policy', "frame-ancestors 'none'")
	}
	const accepted = request.headers.get('accept-encoding') ?? ''
	for (const [encoding, suffix] of ENCODINGS) {
		const compressed = Bun.file(path + suffix)
		if (accepted.includes(encoding) && (await compressed.exists())) {
			headers.set('content-encoding', encoding)
			return new Response(compressed, { headers })
		}
	}
	return new Response(file, { headers })
}
