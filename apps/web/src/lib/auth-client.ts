import { usernameClient } from 'better-auth/client/plugins'
import { createAuthClient } from 'better-auth/react'

// No baseURL → the client calls the same origin it's served from, so the app
// works on any host/port without rebuilding.
// usernameClient adds signIn.username.
export const authClient = createAuthClient({
	plugins: [usernameClient()],
})

export const { signIn, signUp, signOut, useSession } = authClient
