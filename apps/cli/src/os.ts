import { win32 } from 'node:path'
import type { OsName } from './types.js'

export function detectOs(): OsName {
	switch (process.platform) {
		case 'darwin': {
			return 'mac'
		}
		case 'win32': {
			return 'windows'
		}
		case 'linux': {
			return 'linux'
		}
		default: {
			// freebsd/sunos/android: still a usable collector, just an unlabelled box.
			return 'other'
		}
	}
}

/** A bare Windows helper name searches the caller's working directory before PATH. */
export function windowsSystemTool(
	name: 'cmd' | 'wscript' | 'schtasks' | 'powershell',
	root = process.env.SystemRoot,
): string {
	const system = root && /^[a-z]:[\\/]/i.test(root) ? root : 'C:\\Windows'
	return win32.join(system, 'System32', name === 'powershell' ? 'WindowsPowerShell\\v1.0' : '', `${name}.exe`)
}
