// Runs the default drive check when umbrelOS reports that an app changed.
//
// umbrelOS pushes these changes over one open connection, so nothing is asked of
// it while nothing happens. A timer runs only while a new app is waiting, plus
// once an hour to keep the session alive and to notice a dead connection.
const RENEW_MS = 12 * 60 * 60 * 1000
const MAX_RECONNECT_MS = 5 * 60 * 1000

export function createWatcher({umbrel, check, onInstalling, onSignedOut, gatherMs = 2000, reconnectMs = 5000, hourlyMs = 60 * 60 * 1000}) {
	let running = false
	let stream = null
	let checking = false
	let again = false
	let lastRenewed = 0
	let failures = 0
	const timers = {}

	const after = (name, ms, run) => {
		clearTimeout(timers[name])
		timers[name] = setTimeout(run, ms)
		timers[name].unref()
	}

	const failed = (error) => {
		// Umbrel may be restarting, which needs no message.
		if (!error.unreachable) console.error(error.message)
		if (umbrel.signedIn) return
		stop()
		onSignedOut()
	}

	const runCheck = async () => {
		if (!running) return
		if (checking) return void (again = true)
		checking = true
		try {
			// The check says when it needs to run again, or null for "when something changes".
			const next = await check()
			if (running && next !== null) after('check', next, runCheck)
		} catch (error) {
			failed(error)
			if (running) after('check', reconnectMs, runCheck)
		} finally {
			checking = false
			if (again) {
				again = false
				poke()
			}
		}
	}

	// Several changes often come together, so wait a moment and check once.
	const poke = () => {
		if (running) after('check', gatherMs, runCheck)
	}

	const connect = async () => {
		if (!running) return
		const current = umbrel.listen('apps:state:change', {
			onOpen() {
				failures = 0
				// Catches anything that happened while not connected.
				poke()
			},
			onEvent({appId, state}) {
				if (state === 'installing') onInstalling(appId)
				poke()
			},
		})
		stream = current
		const error = await current.closed
		if (!running || stream !== current) return
		stream = null
		if (error) failed(error)
		if (running) after('connect', Math.min(reconnectMs * 2 ** failures++, MAX_RECONNECT_MS), connect)
	}

	const hourly = async () => {
		if (!running) return
		try {
			if (Date.now() - lastRenewed >= RENEW_MS) {
				// umbrelOS ends a session after 7 days without this.
				await umbrel.mutate('user.renewToken')
				lastRenewed = Date.now()
			}
			poke()
		} catch (error) {
			failed(error)
		}
		if (running) after('hourly', hourlyMs, hourly)
	}

	const start = () => {
		if (running) return poke()
		running = true
		failures = 0
		void connect()
		void hourly()
	}

	const stop = () => {
		running = false
		for (const name of Object.keys(timers)) clearTimeout(timers[name])
		stream?.close()
		stream = null
	}

	return {start, stop, poke}
}
