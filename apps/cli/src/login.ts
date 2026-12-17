import { createInterface } from 'node:readline'
import { DEFAULT_ENDPOINT, endpoint } from './config.js'
import type { Store } from './types.js'

/** In a terminal, turn echo off before asking. In a pipeline, read one line and leave
 *  stdin alone on ordinary login, including the detached login after an update. */
export async function readDeviceToken(input: NodeJS.ReadStream = process.stdin): Promise<string> {
	// Readline handles backspace, Ctrl+C and raw mode. No output stream means no echo.
	const terminal = Boolean(input.isTTY)
	const lines = createInterface({ input, terminal })
	lines.on('SIGINT', () => lines.close())
	if (terminal) {
		process.stderr.write('Device token (hidden): ')
	}
	try {
		const { value } = await lines[Symbol.asyncIterator]().next()
		const token = value?.trim()
		if (!token || !/^uf_[A-Za-z0-9_-]+$/.test(token)) {
			throw new Error('expected a device token on stdin')
		}
		return token
	} finally {
		lines.close()
		if (terminal) {
			process.stderr.write('\n')
		}
	}
}

/** Change the destination and its credentials in one store write. A token belongs to the
 *  server that issued it: a new server takes only the token named with it, never the default
 *  or a per-account token kept from the previous one. */
export function pairDevice(store: Store, origin?: string, token?: string, extId?: string): void {
	if (origin && origin !== endpoint(store)) {
		if (!token) {
			throw new Error('changing servers needs its device token · use login --token-stdin --endpoint <url>')
		}
		store.endpoint = origin === DEFAULT_ENDPOINT ? undefined : origin
		store.accountTokens = undefined
	}
	if (token) {
		store.token = token
		if (extId) {
			store.accountTokens = { ...store.accountTokens, [extId]: token }
		}
	}
}
