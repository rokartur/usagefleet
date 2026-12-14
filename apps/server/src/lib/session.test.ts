import { beforeEach, describe, expect, it, vi } from 'vitest'
import { requireAdmin, requireUser } from './session'

const sessions = vi.hoisted(() => ({ signedIn: { email: 'team@example.com', id: 'team' } }))

vi.mock(import('./auth'), () => ({
	auth: { api: { getSession: async () => ({ user: sessions.signedIn }) } } as never,
	viewedAccount: async (userId: string) =>
		userId === 'team' ? { email: 'boss@example.com', id: 'boss' } : undefined,
}))

beforeEach(() => {
	vi.stubEnv('ADMIN_EMAILS', 'boss@example.com')
	sessions.signedIn = { email: 'team@example.com', id: 'team' }
})

const request = (method: string) => new Request('http://localhost/api/web/fleet', { method })

describe(requireUser, () => {
	it('reads the viewed account on a GET and refuses a viewer every other method', async () => {
		await expect(requireUser(request('GET'))).resolves.toMatchObject({ id: 'boss', viewer: true })
		await expect(requireUser(request('POST'))).rejects.toMatchObject({ status: 403 })
	})

	it('leaves any other user on its own account', async () => {
		sessions.signedIn = { email: 'boss@example.com', id: 'boss' }
		await expect(requireUser(request('POST'))).resolves.toMatchObject({ id: 'boss', viewer: false })
	})
})

describe(requireAdmin, () => {
	it('refuses the viewer of an admin', async () => {
		await expect(requireAdmin(request('GET'))).rejects.toMatchObject({ status: 403 })
	})
})
