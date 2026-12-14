import http from 'node:http'

export const UUID = 'uuid-1'

// A stand-in for umbrelOS that follows the rules seen in its 2.0.1 source. It
// records every change, so tests can prove the drive is never written to.
export function fakeUmbrel({folders, files = {}, installed = {}, dependencies = {}, failInstall = [], supported = true, ignoreLink = false}) {
	const state = {folders: new Set(folders), files: {...files}, installed: {...installed}, changes: []}
	const store = ['nextcloud', 'dumbpad', 'bitcoin', 'electrs', 'not-supported'].map((id) => ({id, name: id, icon: '', version: '1', dependencies: dependencies[id] ?? []}))
	const children = (path) => {
		const result = new Map()
		for (const entry of [...state.folders, ...Object.keys(state.files)]) {
			if (!entry.startsWith(`${path}/`)) continue
			const name = entry.slice(path.length + 1).split('/')[0]
			const full = `${path}/${name}`
			result.set(name, {name, path: full, type: full in state.files ? 'text/plain' : 'directory'})
		}
		return [...result.values()]
	}
	const call = {
		'files.externalDevices': () => [{partitions: [{mountpoints: ['/External/Testing'], filesystemUuid: UUID, supportsAppDataRoot: supported}]}],
		'files.list': ({path}) => ({files: children(path)}),
		'appStore.registry': () => [{apps: store}],
		'apps.list': () => Object.entries(state.installed).map(([id, location]) => ({id, state: 'ready', port: 8000, storage: {dataRoot: {location, status: 'available'}}})),
		'apps.state': ({appId}) => ({state: appId in state.installed ? 'ready' : 'not-installed', progress: 0}),
		'files.createDirectory': ({path}) => { state.changes.push(path); state.folders.add(path) },
		'apps.install': ({appId, alternatives}) => {
			state.changes.push(`install ${appId}`)
			state.alternatives = {...state.alternatives, [appId]: alternatives}
			if (failInstall.includes(appId)) throw new Error('download failed')
			const settings = state.files[`/Apps/${appId}/settings.yml`]
			state.installed[appId] = ignoreLink || !settings ? `/Apps/${appId}/data` : JSON.parse(settings).dataRootLocation.path
			return true
		},
		'user.logout': () => true,
	}
	const server = http.createServer(async (request, response) => {
		const url = new URL(request.url, 'http://x')
		let body = ''
		for await (const chunk of request) body += chunk
		const reply = (status, data, headers = {}) => response.writeHead(status, headers).end(typeof data === 'string' ? data : JSON.stringify(data))
		if (url.pathname === '/trpc/user.login') {
			state.login = JSON.parse(body)
			if (state.login.password !== 'test-password') return reply(401, {error: {message: 'Incorrect password', data: {code: 'UNAUTHORIZED'}}})
			return reply(200, {result: {data: 'token'}}, {'Set-Cookie': 'UMBREL_BROWSER_SESSION=session; HttpOnly; Path=/'})
		}
		if (state.expired || request.headers.authorization !== 'Bearer token' || request.headers.cookie !== 'UMBREL_BROWSER_SESSION=session') return reply(401, {error: {message: 'Invalid token', data: {code: 'UNAUTHORIZED'}}})
		const path = url.searchParams.get('path')
		if (url.pathname === '/api/files/download') return path in state.files ? reply(200, state.files[path]) : reply(404, {error: 'not found'})
		if (url.pathname === '/api/files/upload') {
			if (path in state.files) return reply(400, {error: '[destination-already-exists]'})
			state.changes.push(path)
			state.files[path] = body
			return reply(200, {})
		}
		try {
			const input = request.method === 'GET' ? JSON.parse(url.searchParams.get('input') ?? 'null') : JSON.parse(body)
			reply(200, {result: {data: call[url.pathname.slice(6)](input) ?? null}})
		} catch (error) {
			reply(500, {error: {message: error.message}})
		}
	})
	return {state, server}
}
