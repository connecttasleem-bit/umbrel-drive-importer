import http from 'node:http'

export const UUID = 'uuid-1'

// A stand-in for umbrelOS that follows the rules seen in its 2.0.1 source. It
// records every change, so tests can prove the drive is never written to.
const GB = 1024 ** 3

export function fakeUmbrel({folders, files = {}, installed = {}, dependencies = {}, failInstall = [], supported = true, ignoreLink = false, free = 100 * GB, dropMove = false, shares = [], sharePassword = 'old-share-password'}) {
	const streams = new Set()
	const state = {folders: new Set(folders), files: {...files}, installed: {...installed}, changes: [], states: {}, requests: [], drives: true, shares: [...shares], sharePassword}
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
	const remove = (root) => {
		for (const path of [...state.folders]) if (path === root || path.startsWith(`${root}/`)) state.folders.delete(path)
		for (const path of Object.keys(state.files)) if (path.startsWith(`${root}/`)) delete state.files[path]
	}
	const call = {
		'files.externalDevices': () => !state.drives ? [] : [{partitions: [{mountpoints: ['/External/Testing'], filesystemUuid: UUID, supportsAppDataRoot: supported}]}],
		'files.list': ({path}) => {
			const files = children(path)
			if (files.length === 0 && !state.folders.has(path) && path !== '/External/Testing' && path !== '/Home') throw new Error('[does-not-exist]')
			const readOnly = /^\/(External|Network(\/[^/]+)?)$/.test(path) || Object.values(state.installed).some((root) => root && `${path}/`.startsWith(`${root}/`))
			return {files, operations: readOnly ? ['copy'] : ['copy', 'writable']}
		},
		'files.shares': () => state.shares.map((path) => ({path})),
		'files.sharePassword': () => state.sharePassword,
		'files.setSharePassword': ({password}) => { state.sharePassword = password },
		'files.addShare': ({path}) => {
			if (state.shares.includes(path)) throw new Error('[share-already-exists]')
			if (path.startsWith('/Apps')) throw new Error('[operation-not-allowed]')
			state.shares.push(path)
		},
		'appStore.registry': () => [{apps: store}],
		'apps.list': () => Object.entries(state.installed).map(([id, location]) => ({id, name: id, icon: '', state: state.states[id] ?? 'ready', port: 8000, storage: {dataRoot: {location, status: 'available', canMoveExternally: id !== 'not-supported'}}})),
		'apps.state': ({appId}) => ({state: appId in state.installed ? 'ready' : 'not-installed', progress: 0}),
		'files.createDirectory': ({path}) => { state.changes.push(path); state.folders.add(path) },
		'apps.install': ({appId, alternatives}) => {
			state.changes.push(`install ${appId}`)
			state.alternatives = {...state.alternatives, [appId]: alternatives}
			if (failInstall.includes(appId)) throw new Error('download failed')
			const settings = state.files[`/Apps/${appId}/settings.yml`]
			state.installed[appId] = ignoreLink || !settings ? null : JSON.parse(settings).dataRootLocation.path
			// Templates bring their own empty data folders, even for linked apps.
			state.folders.add(`/Apps/${appId}/data/db`)
			return true
		},
		'system.diskUsage': () => ({apps: Object.keys(state.installed).map((id) => ({id, used: 3 * GB}))}),
		'system.systemDiskUsage': () => ({available: free}),
		'files.operationProgress': () => (state.moving ? [{type: 'move', appId: state.moving, percent: 40}] : []),
		'files.trash': ({path}) => {
			const id = path.split('/')[2]
			if (state.installed[id] === null) state.lostData = true
			state.changes.push(`trash ${path}`)
			remove(path)
		},
		'apps.moveDataRoot': async ({appId, destinationParentPath}) => {
			const from = state.installed[appId] ?? `/Apps/${appId}/data`
			const to = destinationParentPath ? `${destinationParentPath}/${appId}` : `/Apps/${appId}/data`
			if (children(to).length) throw new Error(`[apps-data-root-destination-exists] This location already contains an item named '${appId}'`)
			state.changes.push(`move ${from} ${to}`)
			state.moving = appId
			await new Promise((resolve) => setTimeout(resolve, 60))
			state.folders = new Set([...state.folders].map((path) => (path === from || path.startsWith(`${from}/`) ? to + path.slice(from.length) : path)))
			for (const path of Object.keys(state.files).filter((path) => path.startsWith(`${from}/`))) {
				state.files[to + path.slice(from.length)] = state.files[path]
				delete state.files[path]
			}
			state.installed[appId] = destinationParentPath ? to : null
			state.moving = null
			return true
		},
		'user.getHttpApiToken': () => 'url-token',
		'user.renewToken': () => { state.renewed = true; return 'token' },
		'user.logout': () => true,
	}
	// What umbrelOS pushes when an app changes.
	state.emit = (appId, status) => { for (const stream of streams) stream.write(`data: ${JSON.stringify({appId, state: status})}\n\n\n`) }
	state.dropStreams = () => { for (const stream of streams) stream.destroy() }
	state.streams = streams
	const server = http.createServer(async (request, response) => {
		const url = new URL(request.url, 'http://x')
		state.requests.push(url.pathname)
		let body = ''
		for await (const chunk of request) body += chunk
		const reply = (status, data, headers = {}) => response.writeHead(status, headers).end(typeof data === 'string' ? data : JSON.stringify(data))
		if (url.pathname === '/trpc/user.login') {
			state.login = JSON.parse(body)
			if (state.login.password !== 'test-password') return reply(401, {error: {message: 'Incorrect password', data: {code: 'UNAUTHORIZED'}}})
			return reply(200, {result: {data: 'token'}}, {'Set-Cookie': 'UMBREL_BROWSER_SESSION=session; HttpOnly; Path=/'})
		}
		if (url.pathname === '/api/files/download') {
			// Like umbrelOS: the cookie and address token work, the normal token does not.
			const allowed = !request.headers.authorization && request.headers.cookie === 'UMBREL_BROWSER_SESSION=session' && url.searchParams.get('token') === 'url-token'
			const path = url.searchParams.get('path')
			if (!allowed) return reply(401, {error: 'unauthorized'})
			return path in state.files ? reply(200, state.files[path]) : reply(404, {error: 'not found'})
		}
		if (state.expired || request.headers.authorization !== 'Bearer token' || request.headers.cookie !== 'UMBREL_BROWSER_SESSION=session') return reply(401, {error: {message: 'Invalid token', data: {code: 'UNAUTHORIZED'}}})
		if (url.pathname === '/trpc/eventBus.listen') {
			response.writeHead(200, {'Content-Type': 'text/event-stream'}).write('event: connected\ndata: {}\n\n\n')
			streams.add(response)
			return response.on('close', () => streams.delete(response))
		}
		const path = url.searchParams.get('path')
		if (url.pathname === '/api/files/upload') {
			if (path in state.files) return reply(400, {error: '[destination-already-exists]'})
			state.changes.push(path)
			state.files[path] = body
			return reply(200, {})
		}
		try {
			const input = request.method === 'GET' ? JSON.parse(url.searchParams.get('input') ?? 'null') : JSON.parse(body)
			const result = call[url.pathname.slice(6)](input)
			if (dropMove && url.pathname.endsWith('moveDataRoot')) return request.socket.destroy()
			reply(200, {result: {data: (await result) ?? null}})
		} catch (error) {
			reply(500, {error: {message: error.message}})
		}
	})
	return {state, server}
}
