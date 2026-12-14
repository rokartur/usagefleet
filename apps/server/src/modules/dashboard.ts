import { getLiveDashboards, toDashboardDTO } from '../lib/data'
import { getSession } from '../lib/session'

/** Live dashboard data for the signed-in user (polled by the client), one entry
 *  per Anthropic account the fleet reports on. */
export async function GET(request: Request) {
	const session = await getSession(request)
	if (!session) {
		return Response.json({ error: 'unauthorized' }, { status: 401 })
	}
	const dashboards = await getLiveDashboards(session.user.id)
	return Response.json(dashboards.map(toDashboardDTO), {
		headers: { 'cache-control': 'no-store' },
	})
}
