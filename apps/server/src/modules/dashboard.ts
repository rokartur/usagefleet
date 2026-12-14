import { getLiveDashboards, toDashboardDTO } from '../lib/data'
import { requireUser } from '../lib/session'

/** Live dashboard data for the signed-in user (polled by the client), one entry
 *  per Anthropic account the fleet reports on. */
export async function GET(request: Request) {
	const user = await requireUser(request)
	const dashboards = await getLiveDashboards(user.id)
	return Response.json(dashboards.map(toDashboardDTO), {
		headers: { 'cache-control': 'no-store' },
	})
}
