/** Whether visitors may create their own account. Off unless ALLOW_SIGNUP=true:
 *  by default accounts come from the admin panel only. */
export function signupEnabled(): boolean {
	return process.env.ALLOW_SIGNUP === 'true'
}

export const adminEmails = (): string[] =>
	(process.env.ADMIN_EMAILS ?? '')
		.split(',')
		.map(entry => entry.trim().toLowerCase())
		.filter(Boolean)

/** Who may open the admin panel, as a comma-separated ADMIN_EMAILS list.
 *  Deliberately env-only rather than a role column: a compromised session can
 *  never grant itself admin, and there is no first-admin bootstrap problem.
 *  Unset means nobody, i.e. the panel is off. */
export function isAdminEmail(email: string): boolean {
	return adminEmails().includes(email.toLowerCase())
}
