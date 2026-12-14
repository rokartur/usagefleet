import { gunzipSync } from 'node:zlib'
import { fromJSON } from 'seroval'
import { describe, expect, it } from 'vitest'
import { webModule } from './web-module'

const rows = Array.from({ length: 200 }, (_, i) => ({ day: `2026-08-${i}`, tokens: i }))
const app = webModule('/api/web')
	.get('/rows', () => ({ rows }))
	.get('/small', () => ({ ok: true }))

const get = (path: string, acceptEncoding?: string) =>
	app.handle(
		new Request(`http://localhost/api/web${path}`, {
			headers: { 'sec-fetch-site': 'same-origin', ...(acceptEncoding && { 'accept-encoding': acceptEncoding }) },
		}),
	)

describe(webModule, () => {
	it('gzips a large answer for a caller that accepts it', async () => {
		const response = await get('/rows', 'gzip, deflate, br')
		expect(response.headers.get('content-encoding')).toBe('gzip')
		const body = gunzipSync(new Uint8Array(await response.arrayBuffer())).toString()
		expect(fromJSON(JSON.parse(body))).toStrictEqual({ rows })
	})

	it('answers plain to a caller that does not, and for a small body', async () => {
		const plain = await get('/rows')
		expect(plain.headers.get('content-encoding')).toBeNull()
		expect(fromJSON(await plain.json())).toStrictEqual({ rows })
		expect((await get('/small', 'gzip')).headers.get('content-encoding')).toBeNull()
	})
})
