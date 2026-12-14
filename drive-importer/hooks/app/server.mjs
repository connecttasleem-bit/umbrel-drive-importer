import {readFileSync} from 'node:fs'
import http from 'node:http'

import {createDefaultDrive} from './default-drive.mjs'
import {createImporter} from './importer.mjs'
import {createSharing} from './sharing.mjs'
import {createStorage} from './storage.mjs'
import {Umbrel} from './umbrel.mjs'
import {createWatcher} from './watcher.mjs'

const IDLE_SIGN_OUT_MS = 30 * 60 * 1000
// How soon after use memory is given back, and so also the most often it is done.
const TIDY_MS = 20 * 1000
// An open page asks for these by itself, so they do not count as use.
const QUIET = new Set(['/api/status', '/api/default-drive/activity'])
const file = (name) => readFileSync(new URL(name, import.meta.url), 'utf8')

export function createServer({umbrelUrl, pollMs, dataFolder, settleMs, blockedMs, tidyMs = TIDY_MS, watch}) {
	const umbrel = new Umbrel(umbrelUrl)
	const importer = createImporter({umbrel, readKnownApps: () => JSON.parse(file('known-apps.json')), pollMs})
	const storage = createStorage(dataFolder)
	const sharing = createSharing({umbrel, storage})
	const defaultDrive = createDefaultDrive({umbrel, importer, storage, settleMs, blockedMs})
	let job = null
	let lastUsed = Date.now()

	// The session is written down only while a default drive needs it.
	const saveSession = () => {
		if (defaultDrive.enabled && umbrel.signedIn) storage.write('session', umbrel.session)
		else storage.remove('session')
	}

	const watcher = createWatcher({
		umbrel,
		check: async () => {
			const next = job?.running ? null : await defaultDrive.check()
			tidySoon()
			return next
		},
		onInstalling: (id) => defaultDrive.markNew(id),
		onSignedOut: () => storage.remove('session'),
		...watch,
	})
	const watchIfNeeded = () => {
		if (defaultDrive.enabled && umbrel.signedIn) watcher.start()
		else watcher.stop()
	}

	let tidyTimer = null
	const tidySoon = () => {
		// Never postpone a planned run, or steady use would put it off for ever.
		if (!globalThis.gc || tidyTimer) return
		tidyTimer = setTimeout(() => {
			tidyTimer = null
			globalThis.gc()
		}, tidyMs)
		tidyTimer.unref()
	}

	let idleTimer = null
	const signOutWhenIdle = () => {
		clearTimeout(idleTimer)
		if (!umbrel.signedIn || defaultDrive.enabled) return
		idleTimer = setTimeout(() => {
			if (job?.running || Date.now() - lastUsed < IDLE_SIGN_OUT_MS) return signOutWhenIdle()
			void umbrel.signOut()
		}, Math.max(1000, lastUsed + IDLE_SIGN_OUT_MS - Date.now()))
		idleTimer.unref()
	}

	if (defaultDrive.enabled) {
		umbrel.session = storage.read('session')
		watchIfNeeded()
	}

	const finishJob = () => {
		// The person just chose where these go, so the default must not move them.
		defaultDrive.markKnown(...job.items.map(({id}) => id))
		job.running = false
		lastUsed = Date.now()
		// Changes during the job were left alone, so look once now.
		watcher.poke()
		tidySoon()
	}

	const runJob = async (apps, provided) => {
		for (const app of apps) {
			const item = job.items.find(({id}) => id === app.id)
			item.status = 'working'
			try {
				const installed = await importer.connect(app, provided, (progress) => (item.progress = progress))
				for (const id of [app.id, ...(installed.implements ?? [])]) provided[id] = app.id
				Object.assign(item, {status: 'done', port: installed.port, urlPath: installed.path ?? ''})
			} catch (error) {
				Object.assign(item, {status: 'failed', error: error.message})
			}
		}
		finishJob()
	}

	const runMove = async (app, target) => {
		const [item] = job.items
		try {
			const moved = await importer.move(app, target, (progress) => (item.progress = progress))
			Object.assign(item, {status: 'done', port: moved.port, urlPath: moved.path ?? ''})
		} catch (error) {
			Object.assign(item, {status: 'failed', error: error.message})
		}
		finishJob()
	}

	const assertIdle = () => {
		if (defaultDrive.moving) throw new Error(`Wait until ${defaultDrive.moving.name} has moved to ${defaultDrive.name}`)
		if (job?.running) throw new Error('Wait until the current job finishes')
	}

	const routes = {
		'GET /api/status': async () => ({signedIn: umbrel.signedIn, job, defaultDrive: defaultDrive.name}),
		'POST /api/sign-in': async ({password, code}) => {
			if (typeof password !== 'string' || !password) throw new Error('Enter your Umbrel password')
			await umbrel.signIn(password, code || undefined).catch((error) => {
				if (error.message !== 'Incorrect password') throw error
				throw new Error('Umbrel does not accept this password. Use the one for your Umbrel owner account, which is not the same as your Nextcloud password.')
			})
			saveSession()
			watchIfNeeded()
			signOutWhenIdle()
			return {}
		},
		'POST /api/sign-out': async () => {
			assertIdle()
			watcher.stop()
			await umbrel.signOut()
			storage.remove('session')
			job = null
			return {}
		},
		'GET /api/scan': async () => importer.scan(),
		'POST /api/connect': async ({paths}) => {
			assertIdle()
			if (!Array.isArray(paths) || paths.length === 0) throw new Error('Choose at least one app')
			// Trust only a fresh scan, never app details sent by the browser.
			const {apps, provided} = await importer.scan()
			const chosen = paths.map((path) => apps.find((app) => app.path === path))
			if (chosen.some((app) => app?.status !== 'ready')) throw new Error('The drive changed. Scan again.')
			if (new Set(chosen.map(({id}) => id)).size !== chosen.length) throw new Error('Choose only one folder for each app')
			assertIdle()
			const ordered = importer.inInstallOrder(chosen)
			job = {
				type: 'connect',
				running: true,
				items: ordered.map(({id, name, icon, path}) => ({id, name, icon, path, status: 'waiting', progress: 0})),
			}
			void runJob(ordered, {...provided})
			return {job}
		},
		'GET /api/sizes': async () => importer.sizes(),
		'POST /api/move': async ({id, to}) => {
			assertIdle()
			const {movable} = await importer.scan()
			const app = movable.find((candidate) => candidate.id === id)
			const target = app?.targets.find(({path}) => path === to)
			if (!target || !app.settled || !app.available) throw new Error('This app cannot be moved there right now. Scan again.')
			assertIdle()
			job = {
				type: 'move',
				running: true,
				to: target.name,
				items: [{id: app.id, name: app.name, icon: app.icon, status: 'working', progress: 0}],
			}
			void runMove(app, target.path)
			return {job}
		},
		'GET /api/default-drive': async () => defaultDrive.status(),
		'POST /api/default-drive': async ({filesystemUuid}) => {
			assertIdle()
			if (filesystemUuid !== null && typeof filesystemUuid !== 'string') throw new Error('Choose a drive')
			await defaultDrive.set(filesystemUuid)
			saveSession()
			watchIfNeeded()
			signOutWhenIdle()
			return defaultDrive.status()
		},
		'GET /api/default-drive/activity': async () => {
			if (!umbrel.signedIn) throw new Error('Sign in again')
			return defaultDrive.activity()
		},
		'GET /api/sharing': async () => sharing.status(),
		'POST /api/folders': async ({path}) => sharing.browse({path}),
		'POST /api/folders/create': async (input) => sharing.createFolder(input),
		'POST /api/sharing/find': async (input) => sharing.find(input),
		'POST /api/sharing/backup': async (input) => sharing.backup(input),
		'POST /api/sharing/preview': async (input) => sharing.preview(input),
		'POST /api/sharing/restore': async (input) => sharing.restore(input),
		'POST /api/dismiss': async () => {
			if (!job?.running) job = null
			return {}
		},
	}

	const readJson = async (request) => {
		let body = ''
		for await (const chunk of request) {
			body += chunk
			if (body.length > 100_000) throw new Error('Request too large')
		}
		return body ? JSON.parse(body) : {}
	}

	const server = http.createServer(async (request, response) => {
		const {pathname} = new URL(request.url, 'http://localhost')
		const send = (status, type, body) => {
			response.writeHead(status, {
				'Content-Type': type,
				'Cache-Control': 'no-store',
				'X-Content-Type-Options': 'nosniff',
				'Content-Security-Policy':
					"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src https: data:; connect-src 'self'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'",
			})
			response.end(body)
		}
		const sendJson = (status, body) => send(status, 'application/json', JSON.stringify(body))

		if (request.method === 'GET' && pathname === '/') return send(200, 'text/html; charset=utf-8', file('index.html'))
		const route = routes[`${request.method} ${pathname}`]
		if (!route) return sendJson(404, {error: 'Not found'})
		// Other sites cannot add this header, so they cannot trigger actions here.
		if (request.method === 'POST' && request.headers['x-drive-importer'] !== '1') return sendJson(403, {error: 'Forbidden'})
		try {
			const input = request.method === 'POST' ? await readJson(request) : undefined
			if (!QUIET.has(pathname)) lastUsed = Date.now()
			sendJson(200, await route(input))
			if (!QUIET.has(pathname)) tidySoon()
		} catch (error) {
			sendJson(400, {error: error.message, signedIn: umbrel.signedIn})
		}
	})

	server.on('close', () => {
		clearTimeout(idleTimer)
		clearTimeout(tidyTimer)
		watcher.stop()
	})
	return server
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
	const server = createServer({umbrelUrl: process.env.UMBREL_URL, dataFolder: process.env.DATA_FOLDER})
	const storage = createStorage(process.env.DATA_FOLDER)
	try {
		storage.write('write-test', true)
		storage.remove('write-test')
		console.log('Settings folder is writable')
	} catch (error) {
		console.error(`Settings cannot be saved: ${error.message}`)
	}
	server.listen(3000, () => console.log('Drive Importer is ready'))
	for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => process.exit(0))
}
