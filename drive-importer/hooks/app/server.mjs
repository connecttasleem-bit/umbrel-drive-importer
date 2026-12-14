import {readFileSync} from 'node:fs'
import http from 'node:http'

import {createImporter} from './importer.mjs'
import {Umbrel} from './umbrel.mjs'

const IDLE_SIGN_OUT_MS = 30 * 60 * 1000
const file = (name) => readFileSync(new URL(name, import.meta.url), 'utf8')

export function createServer({umbrelUrl}) {
	const umbrel = new Umbrel(umbrelUrl)
	const importer = createImporter({umbrel, knownApps: JSON.parse(file('known-apps.json'))})
	const page = file('index.html')
	let job = null
	let lastUsed = Date.now()

	const runJob = async (apps, provided) => {
		for (const app of apps) {
			const item = job.items.find(({id}) => id === app.id)
			item.status = 'connecting'
			try {
				const installed = await importer.connect(app, provided, (progress) => (item.progress = progress))
				for (const id of [app.id, ...(installed.implements ?? [])]) provided[id] = app.id
				Object.assign(item, {status: 'connected', port: installed.port, urlPath: installed.path ?? ''})
			} catch (error) {
				Object.assign(item, {status: 'failed', error: error.message})
			}
		}
		job.running = false
		lastUsed = Date.now()
	}

	const routes = {
		'GET /api/status': async () => ({signedIn: umbrel.signedIn, job}),
		'POST /api/sign-in': async ({password, code}) => {
			if (typeof password !== 'string' || !password) throw new Error('Enter your Umbrel password')
			await umbrel.signIn(password, code || undefined).catch((error) => {
				if (error.message !== 'Incorrect password') throw error
				throw new Error('Umbrel does not accept this password. Use the one for your Umbrel owner account, which is not the same as your Nextcloud password.')
			})
			return {}
		},
		'POST /api/sign-out': async () => {
			if (job?.running) throw new Error('Wait until connecting finishes')
			await umbrel.signOut()
			job = null
			return {}
		},
		'GET /api/scan': async () => importer.scan(),
		'POST /api/connect': async ({paths}) => {
			if (job?.running) throw new Error('Apps are already being connected')
			if (!Array.isArray(paths) || paths.length === 0) throw new Error('Choose at least one app')
			// Trust only a fresh scan, never app details sent by the browser.
			const {apps, provided} = await importer.scan()
			const chosen = paths.map((path) => apps.find((app) => app.path === path))
			if (chosen.some((app) => app?.status !== 'ready')) throw new Error('The drive changed. Scan again.')
			if (new Set(chosen.map(({id}) => id)).size !== chosen.length) throw new Error('Choose only one folder for each app')
			if (job?.running) throw new Error('Apps are already being connected')
			const ordered = importer.inInstallOrder(chosen)
			job = {
				running: true,
				items: ordered.map(({id, name, icon, path}) => ({id, name, icon, path, status: 'waiting', progress: 0})),
			}
			void runJob(ordered, {...provided})
			return {job}
		},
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

		if (request.method === 'GET' && pathname === '/') return send(200, 'text/html; charset=utf-8', page)
		const route = routes[`${request.method} ${pathname}`]
		if (!route) return sendJson(404, {error: 'Not found'})
		// Other sites cannot add this header, so they cannot trigger actions here.
		if (request.method === 'POST' && request.headers['x-drive-importer'] !== '1') return sendJson(403, {error: 'Forbidden'})
		try {
			const input = request.method === 'POST' ? await readJson(request) : undefined
			if (pathname !== '/api/status') lastUsed = Date.now()
			sendJson(200, await route(input))
		} catch (error) {
			sendJson(400, {error: error.message, signedIn: umbrel.signedIn})
		}
	})

	const idleTimer = setInterval(() => {
		if (!job?.running && Date.now() - lastUsed > IDLE_SIGN_OUT_MS) void umbrel.signOut()
	}, 60_000)
	idleTimer.unref()
	server.on('close', () => clearInterval(idleTimer))
	return server
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
	const server = createServer({umbrelUrl: process.env.UMBREL_URL})
	server.listen(3000, () => console.log('Drive Importer is ready'))
	for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => process.exit(0))
}
