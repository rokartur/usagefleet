import { authenticatePool, listPoolModels } from '../../lib/pool'

export async function GET(req: Request) {
	const auth = await authenticatePool(req, 'pool-models')
	if ('response' in auth) {
		return auth.response
	}
	return listPoolModels(auth.device, req)
}
