import assert from 'node:assert/strict'
import {mkdtempSync, readdirSync, readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {after, test} from 'node:test'

import {createServer} from '../drive-importer/hooks/app/server.mjs'
import {fakeUmbrel, UUID} from './fake-umbrel.mjs'

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)))
const servers = []
after(() => servers.forEach((server) => { server.closeAllConnections(); server.close() }))

async function start(options) {
	const {state, server} = fakeUmbrel(options)
	servers.push(server)
	return {state, ...(await open(await listen(server)))}
}

// Starts Drive Importer. Call it again with the same folder to act as a restart.
async function open(umbrelUrl, dataFolder, options) {
	const app = createServer({umbrelUrl, pollMs: 20, settleMs: 100, blockedMs: 50, watch: {gatherMs: 10, reconnectMs: 20}, dataFolder, ...options})
	const base = await listen(app)
	servers.push(app)
	const request = async (method, path, body, headers = {'X-Drive-Importer': '1'}) => {
		const response = await fetch(base + path, {method, headers, body: body && JSON.stringify(body)})
		return {status: response.status, ...(await response.json())}
	}
	const signIn = () => request('POST', '/api/sign-in', {password: 'test-password'})
	const runJob = async (path, body) => {
		const started = await request('POST', path, body)
		if (started.error) return started
		for (;;) {
			const {job} = await request('GET', '/api/status')
			if (!job.running) return job.items
			await new Promise((resolve) => setTimeout(resolve, 50))
		}
	}
	const connect = (paths) => runJob('/api/connect', {paths})
	const move = (id, to) => runJob('/api/move', {id, to})
	const restart = async (folder) => { await new Promise((resolve) => { app.closeAllConnections(); app.close(resolve) }); return open(umbrelUrl, folder) }
	return {request, signIn, connect, move, restart}
}

const NEXTCLOUD = ['/External/Testing/nextcloud', '/External/Testing/nextcloud/nextcloud', '/External/Testing/nextcloud/db']

test('needs a valid Umbrel login', async () => {
	const {request} = await start({folders: NEXTCLOUD})
	assert.equal((await request('GET', '/api/scan')).status, 400)
	assert.match((await request('POST', '/api/sign-in', {password: 'wrong'})).error, /does not accept/)
	assert.equal((await request('GET', '/api/status')).signedIn, false)
})

test('connects an app in place without touching the drive', async () => {
	const {state, request, signIn, connect} = await start({folders: NEXTCLOUD})
	await signIn()
	const {apps} = await request('GET', '/api/scan')
	assert.deepEqual(apps.map(({id, status, verified}) => [id, status, verified]), [['nextcloud', 'ready', true]])
	const [item] = await connect(['/External/Testing/nextcloud'])
	assert.equal(item.status, 'done', item.error)
	assert.equal(state.installed.nextcloud, '/External/Testing/nextcloud')
	assert.deepEqual(JSON.parse(state.files['/Apps/nextcloud/settings.yml']), {dataRootLocation: {path: '/External/Testing/nextcloud', filesystemUuid: UUID}})
	assert.deepEqual(state.changes, ['/Apps/nextcloud', '/Apps/nextcloud/settings.yml', 'install nextcloud', 'trash /Apps/nextcloud/data'])
	assert.equal((await request('GET', '/api/scan')).apps[0].status, 'connected')
})

test('finds every app, including nested ones, and skips importer backups', async () => {
	const {request, signIn} = await start({folders: [...NEXTCLOUD, '/External/Testing/old/apps/dumbpad/x', '/External/Testing/Umbrel App Importer/a/nextcloud', '/External/Testing/photos/2020', '/External/Testing/bitcoin']})
	await signIn()
	const {apps} = await request('GET', '/api/scan')
	assert.deepEqual(apps.map(({path, status}) => [path, status]).sort(), [
		['/External/Testing/bitcoin', 'empty'],
		['/External/Testing/nextcloud', 'ready'],
		['/External/Testing/old/apps/dumbpad', 'ready'],
	])
})

test('flags unsupported apps and folders that do not look like app data', async () => {
	const {request, signIn, connect} = await start({folders: ['/External/Testing/not-supported/data', '/External/Testing/nextcloud/holiday', '/External/Testing/dumbpad/a']})
	await signIn()
	const {apps} = await request('GET', '/api/scan')
	assert.deepEqual(apps.map(({id, status, verified}) => [id, status, verified]), [['not-supported', 'unsupported-app', true], ['nextcloud', 'ready', false], ['dumbpad', 'ready', true]])
	assert.match((await connect(['/External/Testing/not-supported'])).error, /Scan again/)
})

test('refuses installed apps, unsupported drives and unknown paths', async () => {
	const other = await start({folders: NEXTCLOUD, installed: {nextcloud: null}})
	await other.signIn()
	assert.equal((await other.request('GET', '/api/scan')).apps[0].status, 'installed-elsewhere')
	assert.match((await other.connect(['/External/Testing/nextcloud'])).error, /Scan again/)
	assert.match((await other.connect(['/Home'])).error, /Scan again/)
	assert.deepEqual(other.state.changes, [])
	const unsupported = await start({folders: NEXTCLOUD, supported: false})
	await unsupported.signIn()
	assert.equal((await unsupported.request('GET', '/api/scan')).apps[0].status, 'unsupported-drive')
})

test('never overwrites other settings, and resumes its own link', async () => {
	const path = '/Apps/nextcloud/settings.yml'
	const foreign = await start({folders: NEXTCLOUD, files: {[path]: 'dataRootLocation:\n  path: /External/Testing/nextcloud-old\n  filesystemUuid: uuid-1\n'}})
	await foreign.signIn()
	const [item] = await foreign.connect(['/External/Testing/nextcloud'])
	assert.equal(item.status, 'failed')
	assert.match(item.error, /other settings/)
	assert.ok(!foreign.state.changes.includes('install nextcloud'))

	const failing = []
	const retry = await start({folders: NEXTCLOUD, failInstall: failing})
	await retry.signIn()
	failing.push('nextcloud')
	assert.equal((await retry.connect(['/External/Testing/nextcloud']))[0].error, 'download failed')
	failing.length = 0
	assert.equal((await retry.connect(['/External/Testing/nextcloud']))[0].status, 'done')
})

test('installs dependencies first and reports missing ones', async () => {
	const folders = ['/External/Testing/electrs/a', '/External/Testing/bitcoin/b']
	const both = await start({folders, dependencies: {electrs: ['bitcoin']}})
	await both.signIn()
	await both.connect(['/External/Testing/electrs', '/External/Testing/bitcoin'])
	assert.deepEqual(both.state.changes.filter((change) => change.startsWith('install')), ['install bitcoin', 'install electrs'])
	assert.deepEqual(both.state.alternatives.electrs, {bitcoin: 'bitcoin'})
	const alone = await start({folders, dependencies: {electrs: ['bitcoin']}})
	await alone.signIn()
	assert.match((await alone.connect(['/External/Testing/electrs']))[0].error, /needs bitcoin/)
	assert.deepEqual(alone.state.changes, [])
})

test('reports when Umbrel does not use the drive', async () => {
	const {signIn, connect} = await start({folders: NEXTCLOUD, ignoreLink: true})
	await signIn()
	assert.match((await connect(['/External/Testing/nextcloud']))[0].error, /did not link/)
})

test('asks for sign-in again after the session ends', async () => {
	const {state, signIn, request} = await start({folders: NEXTCLOUD})
	await signIn()
	state.expired = true
	assert.equal((await request('GET', '/api/scan')).signedIn, false)
})

test('rejects actions from other sites', async () => {
	const {request} = await start({folders: NEXTCLOUD})
	assert.equal((await request('POST', '/api/connect', {paths: []}, {})).status, 403)
})

test('passes passwords to Umbrel exactly as typed', async () => {
	const {state, request} = await start({folders: []})
	for (const password of [' spaces ', 'p@$$"w\\o/rd%20+&=#', 'pässwörd😀', 'a'.repeat(80)]) {
		assert.match((await request('POST', '/api/sign-in', {password, code: ''})).error, /does not accept/)
		assert.deepEqual(state.login, {password})
	}
})

const ON_DRIVE = {folders: [...NEXTCLOUD, '/Apps/nextcloud/data/db'], files: {'/External/Testing/nextcloud/db/rows': 'mine'}, installed: {nextcloud: '/External/Testing/nextcloud'}}

test('moves an app to the internal drive over unused empty folders, and back', async () => {
	const {state, signIn, request, move} = await start(ON_DRIVE)
	await signIn()
	assert.deepEqual((await request('GET', '/api/scan')).movable[0].targets, [{path: null, name: 'internal drive'}])
	const [item] = await move('nextcloud', null)
	assert.equal(item.status, 'done', item.error)
	assert.equal(state.installed.nextcloud, null)
	assert.deepEqual(state.files, {'/Apps/nextcloud/data/db/rows': 'mine'})
	assert.deepEqual((await request('GET', '/api/scan')).movable[0].targets, [{path: '/External/Testing', name: 'Testing'}])
	assert.equal((await move('nextcloud', '/External/Testing'))[0].status, 'done')
	assert.deepEqual(state.files, {'/External/Testing/nextcloud/db/rows': 'mine'})
	assert.equal(state.lostData, undefined)
})

test('refuses a move without enough internal space, before changing anything', async () => {
	const {state, signIn, move} = await start({...ON_DRIVE, free: 4 * 1024 ** 3})
	await signIn()
	assert.match((await move('nextcloud', null))[0].error, /4\.0 GB free/)
	assert.deepEqual(state.changes, [])
})

test('refuses to move onto an existing folder, or to a place it did not offer', async () => {
	const {state, signIn, move} = await start({folders: NEXTCLOUD, files: {'/Apps/nextcloud/data/db/rows': 'live'}, installed: {nextcloud: null}})
	await signIn()
	assert.match((await move('nextcloud', '/External/Testing'))[0].error, /already has a folder named nextcloud/)
	assert.match((await move('nextcloud', null)).error, /cannot be moved there/)
	assert.match((await move('nextcloud', '/Home')).error, /cannot be moved there/)
	assert.deepEqual(state.changes, [])
})

test('waits for umbrelOS when the connection drops during a move', async () => {
	const {state, signIn, move} = await start({...ON_DRIVE, dropMove: true})
	await signIn()
	const [item] = await move('nextcloud', null)
	assert.equal(item.status, 'done', item.error)
	assert.equal(state.installed.nextcloud, null)
})

const SHARED = {folders: ['/External/Testing/media', '/Home/Photos', '/Apps/x/y'], shares: ['/Home/Photos', '/External/Testing/media']}
const DRIVE = '/External/Testing'
const BACKUPS = `${DRIVE}/Drive Importer Backups`
// Moves the drive's backup to a fresh install, as a reinstall would.
const reinstall = (state, options = {}) => start({folders: [...SHARED.folders, `${DRIVE}/Drive Importer Backups`], files: Object.fromEntries(Object.entries(state.files).filter(([path]) => path.startsWith(DRIVE))), ...options})

test('backs up shared folders and restores them after a reinstall', async () => {
	const before = await start(SHARED)
	await before.signIn()
	const {path} = await before.request('POST', '/api/sharing/backup', {folder: BACKUPS})
	assert.ok(!before.state.files[path].includes('old-share-password'))
	assert.deepEqual(JSON.parse(before.state.files[path]).folders, SHARED.shares)

	const fresh = await reinstall(before.state, {sharePassword: 'new'})
	await fresh.signIn()
	const {backups} = await fresh.request('GET', '/api/sharing')
	assert.equal(backups.length, 1)
	assert.ok(Math.abs(Date.now() - Date.parse(backups[0].createdAt)) < 60_000)
	const preview = await fresh.request('POST', '/api/sharing/preview', {path})
	assert.deepEqual([preview.hasPassword, preview.folders.map(({status}) => status)], [false, ['ready', 'ready']])
	const {results} = await fresh.request('POST', '/api/sharing/restore', {path, folders: SHARED.shares})
	assert.ok(results.every(({ok}) => ok))
	assert.deepEqual(fresh.state.shares, SHARED.shares)
	assert.equal(fresh.state.sharePassword, 'new')
	assert.deepEqual((await fresh.request('GET', '/api/scan')).apps, [])
})

test('encrypts the sharing password, and a wrong passphrase changes nothing', async () => {
	const before = await start(SHARED)
	await before.signIn()
	assert.match((await before.request('POST', '/api/sharing/backup', {folder: BACKUPS, passphrase: 'short'})).error, /at least 8/)
	const {path} = await before.request('POST', '/api/sharing/backup', {folder: BACKUPS, passphrase: 'correct horse'})
	assert.ok(!before.state.files[path].includes('old-share-password') && !before.state.files[path].includes('correct horse'))

	const fresh = await reinstall(before.state, {sharePassword: 'new'})
	await fresh.signIn()
	const restore = (passphrase) => fresh.request('POST', '/api/sharing/restore', {path, folders: ['/Home/Photos'], passphrase})
	assert.match((await restore('wrong horse')).error, /does not match/)
	assert.deepEqual([fresh.state.shares, fresh.state.sharePassword], [[], 'new'])
	assert.equal((await restore('correct horse')).passwordRestored, true)
	assert.deepEqual([fresh.state.shares, fresh.state.sharePassword], [['/Home/Photos'], 'old-share-password'])
})

test('restoring keeps current shares and reports folders it cannot share', async () => {
	const path = `${DRIVE}/Drive Importer Backups/file-sharing-2026-01-02T03-04-05Z.json`
	const saved = {format: 'drive-importer-file-sharing', version: 1, folders: ['/Home/Photos', '/Home/Gone', '/Apps/x/y']}
	const {state, signIn, request} = await start({...SHARED, files: {[path]: JSON.stringify(saved)}, shares: ['/Home/Photos', '/Home/Other']})
	await signIn()
	const {folders} = await request('POST', '/api/sharing/preview', {path})
	assert.deepEqual(folders.map(({status}) => status), ['shared', 'missing', 'ready'])
	const {results} = await request('POST', '/api/sharing/restore', {path, folders: ['/Home/Photos', '/Apps/x/y']})
	assert.deepEqual(results.map(({ok}) => ok), [true, false])
	assert.match(results[1].error, /does not allow/)
	assert.deepEqual(state.shares, ['/Home/Photos', '/Home/Other'])
	assert.match((await request('POST', '/api/sharing/restore', {path, folders: ['/Home/Secret']})).error, /changed/)
})

test('opens only real backups', async () => {
	const path = `${DRIVE}/Drive Importer Backups/file-sharing-2026-01-02T03-04-05Z.json`
	const {signIn, request} = await start({...SHARED, files: {[path]: '{"folders":"x"}', '/Home/Photos/a.json': '{}'}})
	await signIn()
	assert.match((await request('POST', '/api/sharing/preview', {path})).error, /damaged/)
	assert.match((await request('POST', '/api/sharing/preview', {path: '/Home/Photos/a.json'})).error, /no longer there/)
	const none = await start({folders: ['/External/Testing/media']})
	await none.signIn()
	assert.match((await none.request('POST', '/api/sharing/backup', {folder: BACKUPS})).error, /nothing to back up/)
})

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const until = async (check) => { for (let i = 0; i < 100; i++) { if (await check()) return; await wait(20) } assert.fail('timed out') }
// What installing from the App Store leaves behind.
const installFromStore = (state, id, status = 'ready') => { state.folders.add(`/Apps/${id}`); state.installed[id] = null; state.states[id] = status; state.files[`/Apps/${id}/data/db/new`] = id; state.emit(id, status) }
const ON_INTERNAL = {folders: ['/External/Testing/media'], files: {'/Apps/nextcloud/data/db/rows': 'mine'}, installed: {nextcloud: null}}
const setDefault = (request, filesystemUuid = UUID) => request('POST', '/api/default-drive', {filesystemUuid})

test('moves only newly installed apps to the default drive, after their first start', async () => {
	const {state, signIn, request} = await start(ON_INTERNAL)
	await signIn()
	assert.deepEqual((await setDefault(request)).drive, {filesystemUuid: UUID, name: 'Testing'})
	installFromStore(state, 'dumbpad', 'installing')
	await wait(250)
	assert.deepEqual(state.changes, [])
	state.states.dumbpad = 'ready'
	state.emit('dumbpad', 'ready')
	await wait(50)
	assert.deepEqual(state.changes, [])
	assert.deepEqual((await request('GET', '/api/default-drive')).waiting.map(({id}) => id), ['dumbpad'])
	await until(() => state.installed.dumbpad === '/External/Testing/dumbpad')
	await wait(200)
	assert.equal(state.installed.nextcloud, null)
	assert.deepEqual(state.changes, ['move /Apps/dumbpad/data /External/Testing/dumbpad'])
	assert.equal((await request('GET', '/api/default-drive')).recent[0].status, 'moved')
})

test('leaves an app where it is when the default cannot be used', async () => {
	const {state, signIn, request} = await start({...ON_INTERNAL, files: {...ON_INTERNAL.files, '/External/Testing/dumbpad/old': 'keep'}})
	await signIn()
	await setDefault(request)
	installFromStore(state, 'dumbpad')
	installFromStore(state, 'not-supported')
	await until(async () => (await request('GET', '/api/default-drive')).recent.length === 2)
	const {recent} = await request('GET', '/api/default-drive')
	assert.match(recent.find(({id}) => id === 'dumbpad').error, /already has a folder named dumbpad/)
	assert.equal(recent.find(({id}) => id === 'not-supported').status, 'unsupported')
	assert.equal(state.files['/External/Testing/dumbpad/old'], 'keep')
	assert.deepEqual(state.changes, [])
})

test('waits for an unplugged default drive, and does not undo a manual move', async () => {
	const {state, signIn, request, move} = await start(ON_INTERNAL)
	await signIn()
	await setDefault(request)
	state.drives = false
	installFromStore(state, 'dumbpad')
	await wait(250)
	assert.equal((await request('GET', '/api/default-drive')).connected, false)
	assert.equal(state.installed.dumbpad, null)
	state.drives = true
	await until(() => state.installed.dumbpad)
	await until(async () => (await request('GET', '/api/default-drive')).moving === null)
	const [item] = await move('dumbpad', null)
	assert.equal(item.status, 'done', item.error)
	await wait(250)
	assert.equal(state.installed.dumbpad, null)
})

test('the default survives a restart, and turning it off forgets the session', async () => {
	const folder = mkdtempSync(join(tmpdir(), 'drive-importer-'))
	const first = await start(ON_INTERNAL)
	const second = await first.restart(folder)
	await second.signIn()
	assert.deepEqual(readdirSync(folder), [])
	await setDefault(second.request)
	assert.deepEqual(readdirSync(folder).sort(), ['default-drive.json', 'session.json'])
	assert.ok(!readFileSync(join(folder, 'session.json'), 'utf8').includes('test-password'))

	// Installed while Drive Importer was not running.
	const third = await second.restart(folder)
	installFromStore(first.state, 'dumbpad')
	assert.equal((await third.request('GET', '/api/status')).signedIn, true)
	await until(async () => (await third.request('GET', '/api/default-drive')).recent[0]?.status === 'moved')
	assert.equal(first.state.renewed, true)

	await setDefault(third.request, null)
	assert.deepEqual(readdirSync(folder), [])
	installFromStore(first.state, 'bitcoin')
	await wait(250)
	assert.equal(first.state.installed.bitcoin, null)
})

test('signing out pauses the default until the next sign-in', async () => {
	const {state, signIn, request} = await start(ON_INTERNAL)
	await signIn()
	await setDefault(request)
	await request('POST', '/api/sign-out')
	const {signedIn, defaultDrive} = await request('GET', '/api/status')
	assert.deepEqual([signedIn, defaultDrive], [false, 'Testing'])
	installFromStore(state, 'dumbpad')
	await wait(250)
	assert.equal(state.installed.dumbpad, null)
	await signIn()
	await until(() => state.installed.dumbpad)
})

test('saves a backup in a chosen folder, remembers it, and finds it after a reinstall', async () => {
	const custom = '/Network/nas.local/Family/Umbrel settings'
	const network = ['/Network/nas.local/Family/media']
	const before = await start({...SHARED, folders: [...SHARED.folders, ...network]})
	await before.signIn()
	assert.equal((await before.request('GET', '/api/sharing')).folder, BACKUPS)
	assert.equal((await before.request('POST', '/api/folders/create', {parent: '/Network/nas.local/Family', name: ' Umbrel settings '})).path, custom)
	const {path} = await before.request('POST', '/api/sharing/backup', {folder: custom})
	assert.ok(path.startsWith(`${custom}/file-sharing-`))
	const status = await before.request('GET', '/api/sharing')
	assert.deepEqual([status.folder, status.backups.map(({folder}) => folder)], [custom, [custom]])

	const fresh = await start({folders: [...SHARED.folders, custom], files: {[path]: before.state.files[path]}})
	await fresh.signIn()
	assert.deepEqual((await fresh.request('GET', '/api/sharing')).backups, [])
	const {backups} = await fresh.request('POST', '/api/sharing/find', {folder: custom})
	assert.equal(backups[0].path, path)
	assert.equal((await fresh.request('POST', '/api/sharing/restore', {path, folders: ['/Home/Photos']})).results[0].ok, true)
})

test('the folder chooser offers only places a backup can go', async () => {
	const {state, signIn, request} = await start({...SHARED, folders: [...SHARED.folders, ...NEXTCLOUD, '/External/Testing/lost+found', '/Network/nas.local/Family'], installed: {nextcloud: '/External/Testing/nextcloud'}})
	await signIn()
	const browse = (path) => request('POST', '/api/folders', {path})
	assert.deepEqual((await browse(null)).folders.map(({path}) => path), ['/External/Testing', '/Network', '/Home'])
	const drive = await browse('/External/Testing')
	assert.deepEqual([drive.parent, drive.writable, drive.folders.map(({name}) => name)], [null, true, ['media']])
	assert.equal((await browse('/Network/nas.local')).writable, false)
	assert.equal((await browse('/Network/nas.local/Family')).writable, true)
	for (const path of ['/Apps', '/External', '/Home/../Apps', '/Home//x', '/Homes', 7]) assert.match((await browse(path)).error, /Choose a folder/, String(path))
	assert.match((await browse('/External/Testing/nextcloud/db')).error, /belongs to an app/)

	const before = state.changes.length
	for (const folder of ['/External/Testing/nextcloud', '/External/Testing/gone', '/Network/nas.local', '/Apps/x', undefined]) {
		assert.ok((await request('POST', '/api/sharing/backup', {folder})).error, String(folder))
	}
	for (const name of ['../x', 'a/b', '', '.hidden', 'Media']) assert.ok((await request('POST', '/api/folders/create', {parent: '/External/Testing', name})).error, name)
	assert.equal(state.changes.length, before)
})

test('asks umbrelOS for nothing while nothing happens', async () => {
	const {state, signIn, request} = await start(ON_INTERNAL)
	await signIn()
	await setDefault(request)
	await until(() => state.requests.includes('/trpc/apps.list') && state.streams.size === 1)
	await wait(200)
	state.requests.length = 0
	for (let i = 0; i < 5; i++) assert.equal((await request('GET', '/api/default-drive/activity')).drive.name, 'Testing')
	await wait(500)
	assert.deepEqual(state.requests, [])

	// Turning it off closes the connection too.
	await setDefault(request, null)
	await until(() => state.streams.size === 0)
})

test('reconnects after umbrelOS drops the connection, and catches up', async () => {
	const {state, signIn, request} = await start(ON_INTERNAL)
	await signIn()
	await setDefault(request)
	await until(() => state.streams.size === 1)
	state.dropStreams()
	installFromStore(state, 'dumbpad')
	await until(() => state.installed.dumbpad)
	await until(() => state.streams.size === 1)
})

test('moves an app again when it was uninstalled and installed again', async () => {
	const {state, signIn, request} = await start(ON_INTERNAL)
	await signIn()
	await setDefault(request)
	await until(() => state.streams.size === 1)
	await wait(50)
	installFromStore(state, 'nextcloud', 'installing')
	await wait(50)
	state.states.nextcloud = 'ready'
	state.emit('nextcloud', 'ready')
	await until(() => state.installed.nextcloud)
})

test('stops watching when umbrelOS ends the session', async () => {
	const folder = mkdtempSync(join(tmpdir(), 'drive-importer-'))
	const first = await start(ON_INTERNAL)
	const {signIn, request} = await first.restart(folder)
	await signIn()
	await setDefault(request)
	await until(() => first.state.streams.size === 1)
	first.state.expired = true
	first.state.dropStreams()
	await until(async () => !(await request('GET', '/api/status')).signedIn)
	assert.deepEqual(readdirSync(folder), ['default-drive.json'])
	await wait(50)
	first.state.requests.length = 0
	await wait(200)
	assert.deepEqual(first.state.requests, [])
})

test('gives memory back during steady use, and not while idle', async () => {
	let runs = 0
	const original = globalThis.gc
	globalThis.gc = () => runs++
	try {
		const {server} = fakeUmbrel(ON_INTERNAL)
		servers.push(server)
		const {signIn, request} = await open(await listen(server), undefined, {tidyMs: 60})
		await signIn()
		for (let i = 0; i < 15; i++) { await request('GET', '/api/default-drive'); await wait(20) }
		assert.ok(runs >= 2, `ran ${runs} times`)
		await wait(100)
		const before = runs
		await request('GET', '/api/status')
		await wait(200)
		assert.equal(runs, before)
	} finally {
		globalThis.gc = original
	}
})
