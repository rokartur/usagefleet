import { createFileRoute } from '@tanstack/react-router'
import { authenticatePool, listPoolModels } from '@/lib/pool'

async function GET(req: Request) {
	const auth = await authenticatePool(req, 'pool-models')
	if ('response' in auth) {
		return auth.response
	}
	return listPoolModels(auth.device, req)
}

export const Route = createFileRoute('/api/v1/pool/v1/models')({
	server: {
		handlers: {
			GET: ({ request }) => GET(request),
		},
	},
})
