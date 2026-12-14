// Backs up and restores the folders shared on the network from Files.
//
// A backup is a small JSON file in a folder the person chooses. On an external
// drive or another network device it survives a reinstall.
// It lists folder paths only, never their contents. The sharing password is added
// only on request, and only encrypted with a passphrase the person chooses.
import {promisify} from 'node:util'

export const BACKUP_FOLDER = 'Drive Importer Backups'
const FILE_NAME = /^file-sharing-(\d{4}-\d\d-\d\d)T(\d\d)-(\d\d)-(\d\d)Z\.json$/
const FORMAT = 'drive-importer-file-sharing'
const MAX_BYTES = 1024 ** 2
const MIN_PASSPHRASE = 8

// Loaded only when a password is saved or restored, to keep idle memory low.
const loadCrypto = () => import('node:crypto')

const deriveKey = async (passphrase, salt) => promisify((await loadCrypto()).scrypt)(passphrase, salt, 32, {N: 2 ** 15, r: 8, p: 1, maxmem: 2 ** 26})

const encrypt = async (text, passphrase) => {
	const {createCipheriv, randomBytes} = await loadCrypto()
	const salt = randomBytes(16)
	const iv = randomBytes(12)
	const cipher = createCipheriv('aes-256-gcm', await deriveKey(passphrase, salt), iv)
	const data = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()])
	const encode = (buffer) => buffer.toString('base64')
	return {salt: encode(salt), iv: encode(iv), tag: encode(cipher.getAuthTag()), data: encode(data)}
}

const decrypt = async (box, passphrase) => {
	const {createDecipheriv} = await loadCrypto()
	const decode = (key) => Buffer.from(String(box[key]), 'base64')
	try {
		const tag = decode('tag')
		if (tag.length !== 16) throw new Error('bad tag')
		const decipher = createDecipheriv('aes-256-gcm', await deriveKey(passphrase, decode('salt')), decode('iv'))
		decipher.setAuthTag(tag)
		return Buffer.concat([decipher.update(decode('data')), decipher.final()]).toString('utf8')
	} catch {
		throw new Error('That passphrase does not match this backup')
	}
}

// Where backups may go. Everything else in umbrelOS is internal or read-only.
const isAllowed = (path) => typeof path === 'string' && /^\/(Home|External|Network)(\/|$)/.test(path) && !path.split('/').some((part, index) => part === '.' || part === '..' || (part === '' && index > 0))

const parentOf = (path) => path.slice(0, path.lastIndexOf('/'))
const nameOf = (path) => path.slice(path.lastIndexOf('/') + 1)

export function createSharing({umbrel, storage}) {
	const list = async (path) => (await umbrel.query('files.list', {path, limit: 10000})).files

	const getDrives = async () =>
		(await umbrel.query('files.externalDevices')).flatMap(({partitions}) =>
			partitions.flatMap(({mountpoints}) => mountpoints.map((path) => ({path, name: path.split('/').pop()}))),
		)

	// Lists the folders inside one folder, for the folder chooser.
	const browse = async ({path}) => {
		if (path === null) {
			const network = await list('/Network').catch(() => [])
			const roots = [...(await getDrives()), ...(network.length ? [{path: '/Network', name: 'Network devices'}] : []), {path: '/Home', name: 'Home (internal drive)'}]
			return {path: null, parent: null, writable: false, folders: roots}
		}
		if (!isAllowed(path) || path === '/External') throw new Error('Choose a folder in Home, on an external drive or on a network device')
		const [folder, apps] = await Promise.all([
			umbrel.query('files.list', {path, limit: 10000}).catch((error) => {
				if (/does-not-exist/.test(error.message)) throw new Error(`${path} no longer exists`)
				throw error
			}),
			umbrel.query('apps.list'),
		])
		// App data belongs to its app, so do not offer it.
		const appFolders = new Set(apps.map((app) => app.storage?.dataRoot?.location).filter(Boolean))
		if ([...appFolders].some((location) => path === location || path.startsWith(`${location}/`))) throw new Error('This folder belongs to an app. Choose another folder.')
		const folders = folder.files
			.filter((file) => file.type === 'directory' && file.name !== 'lost+found' && !appFolders.has(file.path))
			.map(({name, path}) => ({name, path}))
		const parent = parentOf(path)
		return {path, parent: ['', '/External'].includes(parent) ? null : parent, writable: folder.operations?.includes('writable') === true, folders}
	}

	const createFolder = async ({parent, name}) => {
		const trimmed = typeof name === 'string' ? name.trim() : ''
		if (!trimmed || /[/\\\p{Cc}]/u.test(trimmed) || trimmed.startsWith('.') || trimmed.length > 100) throw new Error('Enter a folder name without slashes, and not starting with a dot')
		const {writable, folders} = await browse({path: parent})
		if (!writable) throw new Error('umbrelOS does not allow new folders here')
		if (folders.some((folder) => folder.name.toLowerCase() === trimmed.toLowerCase())) throw new Error(`${trimmed} already exists here`)
		await umbrel.mutate('files.createDirectory', {path: `${parent}/${trimmed}`})
		return {path: `${parent}/${trimmed}`}
	}

	const backupsIn = async (folder) =>
		(await list(folder)).flatMap(({name, path, type, size}) => {
			const match = FILE_NAME.exec(name)
			if (!match || type === 'directory' || size > MAX_BYTES) return []
			return [{path, folder, createdAt: `${match[1]}T${match[2]}:${match[3]}:${match[4]}Z`}]
		})

	const newestFirst = (backups) => backups.sort((a, b) => b.createdAt.localeCompare(a.createdAt))

	// The folder used last, and the standard folder on each drive.
	const findBackups = async (drives) => {
		const folders = new Set(drives.map(({path}) => `${path}/${BACKUP_FOLDER}`))
		const last = storage.read('backup-folder')
		if (isAllowed(last)) folders.add(last)
		// A folder may not exist yet, or its drive may be unplugged.
		const found = await Promise.all([...folders].map((folder) => backupsIn(folder).catch((error) => {
			if (error.signedOut || error.unreachable) throw error
			return []
		})))
		return newestFirst(found.flat())
	}

	const find = async ({folder}) => {
		await browse({path: folder})
		return {backups: newestFirst(await backupsIn(folder))}
	}

	// The folder used last if it is still there, or the standard one on a drive.
	const suggestFolder = async (drives) => {
		const last = storage.read('backup-folder')
		if (isAllowed(last) && (await browse({path: last}).then(({writable}) => writable, () => false))) return last
		return `${drives[0]?.path ?? '/Home'}/${BACKUP_FOLDER}`
	}

	const status = async () => {
		const drives = await getDrives()
		const [shares, backups] = await Promise.all([umbrel.query('files.shares'), findBackups(drives)])
		return {backups, shares: shares.map(({path}) => path), folder: await suggestFolder(drives)}
	}

	const backup = async ({folder, passphrase}) => {
		const shares = (await umbrel.query('files.shares')).map(({path}) => path)
		if (shares.length === 0) throw new Error('No folders are shared, so there is nothing to back up')
		if (passphrase !== undefined && (typeof passphrase !== 'string' || passphrase.length < MIN_PASSPHRASE)) {
			throw new Error(`Use a passphrase of at least ${MIN_PASSPHRASE} characters`)
		}
		// Only the standard folder is created here. If a chosen folder is gone, say so.
		const standard = isAllowed(folder) && nameOf(folder) === BACKUP_FOLDER
		const {writable} = await browse({path: standard ? parentOf(folder) : folder})
		if (!writable) throw new Error('umbrelOS does not allow saving in this folder. Choose another one.')
		const contents = {format: FORMAT, version: 1, folders: shares}
		if (passphrase) contents.password = await encrypt(await umbrel.query('files.sharePassword'), passphrase)
		if (standard) await umbrel.mutate('files.createDirectory', {path: folder})
		const stamp = new Date().toISOString().slice(0, 19).replaceAll(':', '-')
		const path = `${folder}/file-sharing-${stamp}Z.json`
		const text = `${JSON.stringify(contents, null, '\t')}\n`
		await umbrel.createFile(path, text)
		if ((await umbrel.readFile(path)) !== text) throw new Error('The backup could not be read back. Try again.')
		try {
			storage.write('backup-folder', folder)
		} catch {
			// Only a convenience. The backup itself is saved.
		}
		return {path}
	}

	// Anyone can edit a file on a drive, so open only real backups and check them.
	const open = async (path) => {
		const folder = typeof path === 'string' ? parentOf(path) : ''
		const found = isAllowed(folder) && (await backupsIn(folder).catch(() => [])).some((candidate) => candidate.path === path)
		if (!found) throw new Error('That backup is no longer there. Scan again.')
		const text = await umbrel.readFile(path)
		let contents
		try {
			contents = JSON.parse(text)
		} catch {}
		const valid =
			contents?.format === FORMAT &&
			contents.version === 1 &&
			Array.isArray(contents.folders) &&
			contents.folders.every((folder) => typeof folder === 'string' && folder.startsWith('/'))
		if (!valid) throw new Error('This file is not a file sharing backup, or it is damaged')
		return {folders: [...new Set(contents.folders)], password: contents.password ?? null}
	}

	const preview = async ({path}) => {
		const {folders, password} = await open(path)
		const shared = new Set((await umbrel.query('files.shares')).map((share) => share.path))
		const exists = (folder) => umbrel.query('files.list', {path: folder, limit: 1}).then(() => true, () => false)
		const result = []
		for (const folder of folders) {
			result.push({path: folder, status: shared.has(folder) ? 'shared' : (await exists(folder)) ? 'ready' : 'missing'})
		}
		return {folders: result, hasPassword: Boolean(password)}
	}

	// Adds shares and never removes any, so nothing shared today is lost.
	const restore = async ({path, folders, passphrase}) => {
		const saved = await open(path)
		if (!Array.isArray(folders) || folders.some((folder) => !saved.folders.includes(folder))) {
			throw new Error('The backup changed. Scan again.')
		}
		if (passphrase !== undefined && !saved.password) throw new Error('This backup has no sharing password')
		// Check the passphrase first, so a typo changes nothing.
		const password = passphrase === undefined ? null : await decrypt(saved.password, String(passphrase))

		const results = []
		// Keep the saved order. umbrelOS numbers folders with equal names by order.
		for (const folder of saved.folders.filter((candidate) => folders.includes(candidate))) {
			try {
				await umbrel.mutate('files.addShare', {path: folder})
				results.push({path: folder, ok: true})
			} catch (error) {
				if (error.signedOut || error.unreachable) throw error
				if (/share-already-exists/.test(error.message)) results.push({path: folder, ok: true})
				else if (/operation-not-allowed/.test(error.message)) results.push({path: folder, ok: false, error: 'umbrelOS does not allow sharing this folder'})
				else results.push({path: folder, ok: false, error: error.message})
			}
		}
		if (password !== null) await umbrel.mutate('files.setSharePassword', {password})
		return {results, passwordRestored: password !== null}
	}

	return {status, browse, createFolder, find, backup, preview, restore}
}
