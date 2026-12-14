// Finds app folders on external drives and links apps to them in place.
//
// How linking works: umbrelOS stores an app's external location in
// /Apps/<id>/settings.yml and keeps that file when it installs the app. Writing
// the link first means the app starts on the drive's data from its first launch.
//
// This file only creates that link and installs the app. It never copies, moves,
// changes or deletes anything on the drive, and it never uninstalls an app.

const MAX_DEPTH = 3
const MAX_FOLDERS = 400
// lost+found belongs to the filesystem. The second holds copies made by the
// "Umbrel App Importer" Chrome extension, which must not be offered as apps.
const IGNORED_FOLDERS = new Set(['lost+found', 'Umbrel App Importer'])

// Matches "path" in both JSON and YAML, with or without quotes.
const linksTo = (settings, path) =>
	[...settings.matchAll(/["']?path["']?\s*:\s*(?:"([^"]*)"|'([^']*)'|([^\n,}]*))/g)].some(
		(match) => (match[1] ?? match[2] ?? match[3]).trim() === path,
	)

export function createImporter({umbrel, knownApps}) {
	const list = async (path) => {
		const {files} = await umbrel.query('files.list', {path, limit: 10000})
		return files
	}

	const scan = async () => {
		const [devices, registry, installed] = await Promise.all([
			umbrel.query('files.externalDevices'),
			umbrel.query('appStore.registry'),
			umbrel.query('apps.list'),
		])
		const storeApps = new Map()
		for (const {apps} of registry) for (const app of apps) if (!storeApps.has(app.id)) storeApps.set(app.id, app)
		const installedApps = new Map(installed.map((app) => [app.id, app]))
		const provided = new Map()
		for (const app of installed) for (const id of [app.id, ...(app.implements ?? [])]) provided.set(id, app.id)

		const drives = devices.flatMap(({partitions}) =>
			partitions.flatMap((partition) =>
				partition.mountpoints.map((path) => ({
					path,
					name: path.split('/').pop(),
					supported: partition.supportsAppDataRoot === true && Boolean(partition.filesystemUuid),
					filesystemUuid: partition.filesystemUuid,
				})),
			),
		)

		const apps = []
		let visited = 0
		let truncated = false
		for (const drive of drives) {
			const visit = async (path, depth) => {
				if (visited++ >= MAX_FOLDERS) {
					truncated = true
					return
				}
				const folders = (await list(path)).filter((file) => file.type === 'directory' && !IGNORED_FOLDERS.has(file.name))
				for (const folder of folders) {
					const app = storeApps.get(folder.name)
					if (app) apps.push(await describe(app, folder.path, drive))
					else if (depth < MAX_DEPTH) await visit(folder.path, depth + 1)
				}
			}
			await visit(drive.path, 1)
		}

		async function describe(app, path, drive) {
			const contents = (await list(path)).map((file) => file.name)
			const expected = knownApps[app.id]
			const current = installedApps.get(app.id)
			const location = current?.storage?.dataRoot?.location
			const missing = (app.dependencies ?? []).filter((id) => !provided.has(id))
			let status = 'ready'
			if (current && location === path) status = 'connected'
			else if (current) status = 'installed-elsewhere'
			else if (!expected) status = 'unsupported-app'
			else if (!drive.supported) status = 'unsupported-drive'
			else if (contents.length === 0) status = 'empty'
			return {
				id: app.id,
				name: app.name,
				icon: app.icon,
				version: app.version,
				path,
				drive: drive.name,
				filesystemUuid: drive.filesystemUuid,
				status,
				running: current ? ['ready', 'running'].includes(current.state) : false,
				port: current?.port ?? null,
				urlPath: current?.path ?? '',
				// False when the folder has none of the subfolders this app creates.
				// Some apps have no fixed subfolders, so their name is all there is.
				verified: !expected?.length || expected.some((name) => contents.includes(name)),
				contents: contents.slice(0, 6),
				dependencies: app.dependencies ?? [],
				missing,
			}
		}

		// Two folders for one app cannot both be connected, so let the person pick.
		const counts = new Map()
		for (const {id} of apps) counts.set(id, (counts.get(id) ?? 0) + 1)
		for (const app of apps) app.duplicate = counts.get(app.id) > 1
		const connectable = new Set(apps.filter(({status}) => status === 'ready').map(({id}) => id))
		for (const app of apps) {
			app.onDrive = app.missing.filter((id) => connectable.has(id))
			app.missing = app.missing.filter((id) => !connectable.has(id))
		}
		return {drives: drives.map(({name, path, supported}) => ({name, path, supported})), apps, provided: Object.fromEntries(provided), truncated}
	}

	// Put providers before the apps that depend on them.
	const inInstallOrder = (apps) => {
		const byId = new Map(apps.map((app) => [app.id, app]))
		const ordered = []
		const visited = new Set()
		const visit = (app) => {
			if (visited.has(app.id)) return
			visited.add(app.id)
			for (const id of app.dependencies) if (byId.has(id)) visit(byId.get(id))
			ordered.push(app)
		}
		apps.forEach(visit)
		return ordered
	}

	const ensureLink = async (app) => {
		const folder = `/Apps/${app.id}`
		const link = {dataRootLocation: {path: app.path, filesystemUuid: app.filesystemUuid}}
		await umbrel.mutate('files.createDirectory', {path: folder})
		if ((await list(folder)).some((file) => file.name === 'settings.yml')) {
			// Left by an earlier attempt. Continue if it is this same link, and
			// otherwise stop before installing. Never overwrite existing settings.
			const settings = await umbrel.readFile(`${folder}/settings.yml`)
			if (settings.includes(app.filesystemUuid) && linksTo(settings, app.path)) return
			throw new Error(`Umbrel still has other settings for ${app.name} in ${folder}. Remove that folder in Files, then try again.`)
		}
		// JSON is valid YAML, so no YAML library is needed.
		await umbrel.createFile(`${folder}/settings.yml`, `${JSON.stringify(link)}\n`)
	}

	const connect = async (app, provided, onProgress) => {
		const state = await umbrel.query('apps.state', {appId: app.id})
		if (state.state !== 'not-installed') throw new Error(`${app.name} is already installed`)
		const missing = app.dependencies.filter((id) => !provided[id])
		if (missing.length > 0) throw new Error(`${app.name} needs ${missing.join(', ')}. Install it first.`)

		await ensureLink(app)

		const alternatives = Object.fromEntries(app.dependencies.map((id) => [id, provided[id]]))
		let polling = true
		const poll = (async () => {
			while (polling) {
				await new Promise((resolve) => setTimeout(resolve, 1500))
				const current = await umbrel.query('apps.state', {appId: app.id}).catch(() => null)
				if (polling && current?.state === 'installing') onProgress(Math.round(current.progress))
			}
		})()
		try {
			await umbrel.mutate('apps.install', {appId: app.id, alternatives})
		} finally {
			polling = false
			await poll
		}

		const current = (await umbrel.query('apps.list')).find((candidate) => candidate.id === app.id)
		const dataRoot = current?.storage?.dataRoot
		if (dataRoot?.location !== app.path) {
			throw new Error(`${app.name} was installed, but umbrelOS did not link it to the drive. Your drive was not changed.`)
		}
		if (dataRoot.status !== 'available') throw new Error(`${app.name} is linked, but its folder on the drive is not available`)
		return current
	}

	return {scan, connect, inInstallOrder}
}
