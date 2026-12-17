import { beforeEach, describe, expect, it, vi } from 'vitest'
import { seedAdmins } from './accounts'

const internalAdapter = vi.hoisted(() => {
	const users = [
		{ accounts: [{ providerId: 'credential' }], email: 'set@example.com', user: { id: 'has-password' } },
		{ accounts: [{ providerId: 'github' }], email: 'github@example.com', user: { id: 'github-only' } },
	]
	return {
		createUser: vi.fn(async () => ({ id: 'created' })),
		deleteUserSessions: vi.fn(),
		findAccounts: vi.fn(async (userId: string) => users.find(row => row.user.id === userId)?.accounts ?? []),
		findUserByEmail: vi.fn(async (email: string) => users.find(row => row.email === email) ?? null),
		linkAccount: vi.fn(),
		updatePassword: vi.fn(),
	}
})

const revoked = vi.hoisted(() => vi.fn<(set: { revoked: boolean }) => void>())
const pushesDropped = vi.hoisted(() => vi.fn<() => void>())
// Cast as in device-auth.test.ts: the stub is the query builder under test.
vi.mock(import('../db'), () => ({
	db: {
		delete: () => ({ where: async () => pushesDropped() }),
		update: () => ({ set: (set: { revoked: boolean }) => ({ where: async () => revoked(set) }) }),
	} as never,
}))

vi.mock(import('./auth'), () => ({
	auth: {
		$context: Promise.resolve({
			internalAdapter,
			password: {
				config: { maxPasswordLength: 128, minPasswordLength: 8 },
				hash: async (password: string) => `hash:${password}`,
			},
		}),
	} as never,
}))

beforeEach(() => {
	vi.unstubAllEnvs()
	vi.clearAllMocks()
})

describe(seedAdmins, () => {
	it('creates a missing admin, gives a password to one without, and leaves a set password alone', async () => {
		vi.stubEnv('ADMIN_EMAILS', 'new@example.com, github@example.com, set@example.com')
		vi.stubEnv('ADMIN_PASSWORD', 'correct-horse')
		await seedAdmins()

		expect(internalAdapter.createUser).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ email: 'new@example.com' }),
			{ method: 'email-password' },
		)
		expect(internalAdapter.linkAccount.mock.calls.map(([row]) => row.userId)).toStrictEqual([
			'created',
			'github-only',
		])
		expect(internalAdapter.linkAccount.mock.calls[0][0].password).toBe('hash:correct-horse')
		expect(internalAdapter.updatePassword).not.toHaveBeenCalled()
		// The row that had no password changes hands: its device tokens end. The new account has none.
		expect(revoked).toHaveBeenCalledExactlyOnceWith({ revoked: true })
		expect(pushesDropped).toHaveBeenCalledOnce()
	})

	it('does nothing without ADMIN_PASSWORD', async () => {
		vi.stubEnv('ADMIN_EMAILS', 'new@example.com')
		vi.stubEnv('ADMIN_PASSWORD', '')
		await seedAdmins()
		expect(internalAdapter.findUserByEmail).not.toHaveBeenCalled()
	})

	it('refuses an ADMIN_PASSWORD too short to sign in with', async () => {
		vi.stubEnv('ADMIN_EMAILS', 'new@example.com')
		vi.stubEnv('ADMIN_PASSWORD', 'short')
		await expect(seedAdmins()).rejects.toThrow('8 to 128')
		expect(internalAdapter.createUser).not.toHaveBeenCalled()
	})
})
