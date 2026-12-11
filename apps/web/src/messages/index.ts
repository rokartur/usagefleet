import { auth } from './auth'
import { common } from './common'
import { dash } from './dash'
import { landing } from './landing'

/** Every namespace carries its own `en`/`pl` pair so the two languages sit next
 *  to each other in review, and so each area of the app is one file. Assembled
 *  here into the shape use-intl wants: locale first, namespace second. */
const NAMESPACES = { auth, common, dash, landing }

export const MESSAGES = {
	en: {
		auth: NAMESPACES.auth.en,
		common: NAMESPACES.common.en,
		dash: NAMESPACES.dash.en,
		landing: NAMESPACES.landing.en,
	},
	pl: {
		auth: NAMESPACES.auth.pl,
		common: NAMESPACES.common.pl,
		dash: NAMESPACES.dash.pl,
		landing: NAMESPACES.landing.pl,
	},
}
