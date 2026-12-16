import { and, or, sql } from 'drizzle-orm'
import { claudeAccounts } from '../db/schema'
import { connectedPoolAccount } from './pool-oauth'

export const collectorDomain = () => process.env.COLLECTOR_ACCOUNT_DOMAIN?.trim().toLowerCase()

/** The address comes from the collector. This filters accidental reports, not device authentication. */
export function acceptsEmail(email: string | null | undefined): boolean {
	const domain = collectorDomain()
	return !domain || (/^[^@\s]+@[^@\s]+$/.test(email ?? '') && email?.split('@')[1]?.toLowerCase() === domain)
}

/** Explicit pool connections stay visible regardless of the domain used for automatic discovery. */
export function visibleAccount() {
	const domain = collectorDomain()
	if (!domain) {
		return
	}
	return or(
		connectedPoolAccount(),
		and(
			sql`${claudeAccounts.email} ~ '^[^@[:space:]]+@[^@[:space:]]+$'`,
			sql`lower(split_part(${claudeAccounts.email}, '@', 2)) = ${domain}`,
		),
	)
}
