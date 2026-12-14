// Moves newly installed apps to the drive the person chose as the default.
//
// umbrelOS has no setting for this and always installs to the internal drive. So
// this watches for apps that were not installed before, lets each one finish its
// first start, and then uses umbrelOS's own mover. Apps that were already there
// when the default was chosen are never moved.
const SETTLED = ['ready', 'running', 'stopped']
const CHANGING = ['installing', 'updating', 'uninstalling']
const MAX_RECENT = 8

export function createDefaultDrive({umbrel, importer, storage, settleMs = 2 * 60 * 1000}) {
	// {drive: {filesystemUuid, name}, known: [ids], recent: [{id, name, status, error}]}
	let config = storage.read('default-drive')
	// When each new app was first seen settled. Starts again after a restart.
	const settledSince = new Map()
	let waiting = []
	let moving = null

	const save = () => storage.write('default-drive', config)
	const listApps = () => umbrel.query('apps.list')
	const getDrives = async () =>
		(await umbrel.query('files.externalDevices')).flatMap(({partitions}) =>
			partitions.flatMap(({mountpoints, filesystemUuid, supportsAppDataRoot}) =>
				supportsAppDataRoot === true && filesystemUuid ? mountpoints.map((path) => ({path, name: path.split('/').pop(), filesystemUuid})) : [],
			),
		)

	const markKnown = (...ids) => {
		if (!config) return
		config.known = [...new Set([...config.known, ...ids])]
		save()
	}
	const report = (app, status, error) => {
		config.recent = [{id: app.id, name: app.name, status, drive: config.drive.name, ...(error ? {error} : {})}, ...config.recent.filter(({id}) => id !== app.id)].slice(0, MAX_RECENT)
	}

	const status = async () => {
		const drives = await getDrives()
		return {
			drives: drives.map(({name, filesystemUuid}) => ({name, filesystemUuid})),
			drive: config?.drive ?? null,
			connected: Boolean(config) && drives.some(({filesystemUuid}) => filesystemUuid === config.drive.filesystemUuid),
			waiting,
			moving,
			recent: config?.recent ?? [],
		}
	}

	const set = async (filesystemUuid) => {
		if (filesystemUuid === null) {
			config = null
			waiting = []
			settledSince.clear()
			storage.remove('default-drive')
			return
		}
		const drive = (await getDrives()).find((candidate) => candidate.filesystemUuid === filesystemUuid)
		if (!drive) throw new Error('That drive is not connected. Scan again.')
		const chosen = {filesystemUuid, name: drive.name}
		// Changing from one drive to another keeps apps that are still waiting.
		const known = config?.known ?? (await listApps()).filter(({state}) => state !== 'installing').map(({id}) => id)
		const next = {drive: chosen, known, recent: config?.recent ?? []}
		storage.write('default-drive', next)
		config = next
	}

	// Handles at most one app at a time. Returns without acting when it must wait.
	const check = async () => {
		if (!config) return
		const apps = await listApps()
		const installed = new Set(apps.map(({id}) => id))
		// Forget uninstalled apps, so installing one again counts as new.
		const known = config.known.filter((id) => installed.has(id))
		if (known.length !== config.known.length) {
			config.known = known
			save()
		}
		for (const id of settledSince.keys()) if (!installed.has(id)) settledSince.delete(id)

		const candidates = []
		for (const app of apps) {
			if (config.known.includes(app.id) || app.state === 'installing') continue
			const dataRoot = app.storage?.dataRoot
			if (dataRoot?.location) markKnown(app.id)
			else if (!dataRoot?.canMoveExternally) {
				report(app, 'unsupported')
				markKnown(app.id)
			} else {
				candidates.push(app)
				if (!SETTLED.includes(app.state)) settledSince.delete(app.id)
				else if (!settledSince.has(app.id)) settledSince.set(app.id, Date.now())
			}
		}
		waiting = candidates.map(({id, name}) => ({id, name}))
		if (apps.some(({state}) => CHANGING.includes(state))) return
		const app = candidates.find(({id}) => settledSince.has(id) && Date.now() - settledSince.get(id) >= settleMs)
		if (!app) return
		const drive = (await getDrives()).find(({filesystemUuid}) => filesystemUuid === config?.drive.filesystemUuid)
		if (!drive) return

		moving = {id: app.id, name: app.name, progress: 0}
		waiting = waiting.filter(({id}) => id !== app.id)
		try {
			await importer.move(app, drive.path, (progress) => moving && (moving.progress = progress))
			if (config) report(app, 'moved')
		} catch (error) {
			// Not the app's fault, so leave it waiting and try again later.
			if (error.unreachable || error.signedOut || !umbrel.signedIn) throw error
			if (config) report(app, 'failed', error.message)
		} finally {
			moving = null
			settledSince.delete(app.id)
		}
		markKnown(app.id)
	}

	return {
		status,
		set,
		check,
		markKnown,
		get enabled() {
			return config !== null
		},
		get name() {
			return config?.drive.name ?? null
		},
		get moving() {
			return moving
		},
	}
}
