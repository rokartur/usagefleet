import { definePlugin } from 'nitro'
import { seedAdmins } from '../lib/accounts'

// Once at boot, after the migrations the entrypoint ran: ADMIN_PASSWORD is how a fresh server gets its first account.
export default definePlugin(() => {
	seedAdmins().catch(error => console.error('admin seed failed', error))
})
