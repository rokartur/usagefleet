// Every cell lives on the throwaway local server; nothing here may reach a shared database.
const BASE = process.env.LOADTEST_PG ?? 'postgres://postgres:loadtest@127.0.0.1:5434'

const host = new URL(BASE).hostname
if (host !== 'localhost' && host !== '127.0.0.1') {
	throw new Error(`loadtest refuses to run against ${host}: point LOADTEST_PG at localhost`)
}

export const DIMENSIONS = [
	'baseline',
	'tenants',
	'events_history',
	'events_density',
	'devices',
	'groups',
	'accounts',
	'change_points',
	'limit_samples',
	'project_merges',
]

export const cellDb = (dimension: string, scale: number) => `lt_${dimension}_${scale}`
export const serverUrl = () => `${BASE}/postgres`
export const cellUrl = (dimension: string, scale: number) => `${BASE}/${cellDb(dimension, scale)}`
