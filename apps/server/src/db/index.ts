import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import * as schema from './schema'

export * as schema from './schema'

const connectionString =
	process.env.DATABASE_URL ??
	(process.env.NODE_ENV === 'production'
		? (() => {
				throw new Error('DATABASE_URL is not set')
			})()
		: 'postgresql://app:app@localhost:5432/app')

// A stray DATABASE_URL in the shell outranks .env, so a local `vite dev` can
// silently sign users up in the deployed database. Refuse a non-local host in
// development rather than discover it from the rows afterwards. Tests import
// this module for its types and never open the socket, so they are exempt.
if (process.env.NODE_ENV === 'development' && process.env.ALLOW_REMOTE_DB !== '1') {
	const { hostname } = new URL(connectionString)
	if (hostname !== 'localhost' && hostname !== '127.0.0.1' && hostname !== 'db') {
		throw new Error(
			`Refusing to run in development against ${hostname}. Point DATABASE_URL at localhost, or set ALLOW_REMOTE_DB=1 if you meant it.`,
		)
	}
}

// Reuse a single client across hot-reloads in dev.
// max 10 matches one standalone server; connect/idle timeouts avoid hung sockets
// against managed Postgres. SSL is taken from the URL (e.g. ?sslmode=require).
//
// statement_timeout bounds how long one query may hold its connection. Without
// it a single slow scan keeps its slot until it finishes, so ten of them empty
// the pool and every other request — ingest, guard, sign-in — queues behind them
// with nothing in the logs to say why. 15s is far above any query on a hot path
// and still releases the pool long before a user gives up. The one query that
// can legitimately approach it is the all-time history scan (data.ts), which is
// unbounded by design and runs at most once a minute per user behind its cache;
// past that size it needs a retention or rollup policy, not a longer ceiling.
//
// jit off: the fold scans cost past jit_above_cost, and compiling them took
// 130-170 ms per query in loadtest/ while saving less than that.
//
// work_mem 16MB: at Postgres' 4MB default the planner sorts the folded rows on
// disk to group them, where a hash aggregate in memory is a third faster
// (loadtest/). Per sort or hash node, so one fold query can take a few of these.
const globalForDb = globalThis as unknown as {
	__pg?: ReturnType<typeof postgres>
}
const client =
	globalForDb.__pg ??
	postgres(connectionString, {
		connect_timeout: 10,
		connection: { jit: 'off', statement_timeout: 15_000, work_mem: '16MB' },
		idle_timeout: 20,
		max: 10,
		prepare: false,
	})
if (process.env.NODE_ENV !== 'production') {
	globalForDb.__pg = client
}

export const db = drizzle(client, { schema })
