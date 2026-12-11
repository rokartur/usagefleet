import { createCsrfMiddleware, createStart } from '@tanstack/react-start'

// A server function also runs for a plain form POST, and the SameSite=Lax session
// cookie rides along from a sibling subdomain: only same-origin requests reach one.
const csrfMiddleware = createCsrfMiddleware({ filter: ctx => ctx.handlerType === 'serverFn' })

// Cloudflare answers a down origin (521 etc.) with JSON when Accept lists
// application/json, and Start's client returns any unserialized JSON as the
// function's result. Only Start's own errors carry x-tss-serialized.
export const startInstance = createStart(() => ({
	requestMiddleware: [csrfMiddleware],
	serverFns: {
		fetch: async (input, init) => {
			const response = await fetch(input, init)
			if (response.status >= 500 && !response.headers.has('x-tss-serialized')) {
				throw new Error(`Server unavailable (${response.status})`)
			}
			return response
		},
	},
}))
