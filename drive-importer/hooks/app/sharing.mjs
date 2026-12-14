// Backs up and restores the folders shared on the network from Files.
//
// A backup is a small JSON file on an external drive, so it survives a reinstall.
// It lists folder paths only, never their contents. The sharing password is added
// only on request, and only encrypted with a passphrase the person chooses.
import {createCipheriv, createDecipheriv, randomBytes, scrypt} from 'node:crypto'
import {promisify} from 'node:util'

export const BACKUP_FOLDER = 'Drive Importer Backups'
const FILE_NAME = /^file-sharing-(\d{4}-\d\d-\d\d)T(\d\d)-(\d\d)-(\d\d)Z\.json$/
const FORMAT = 'drive-importer-file-sharing'
const MAX_BYTES = 1024 ** 2
const MIN_PASSPHRASE = 8

const deriveKey = (passphrase, salt) => promisify(scrypt)(passphrase, salt, 32, {N: 2 ** 15, r: 8, p: 1, maxmem: 2 ** 26})

const encrypt = async (text, passphrase) => {
	const salt = randomBytes(16)
	const iv = randomBytes(12)
	const cipher = createCipheriv('aes-256-gcm', await deriveKey(passphrase, salt), iv)
	const data = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()])
	const encode = (buffer) => buffer.toString('base64')
	return {salt: encode(salt), iv: encode(iv), tag: encode(cipher.getAuthTag()), data: encode(data)}
}

const decrypt = async (box, passphrase) => {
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

export function createSharing({umbrel}) {
	const list = async (path) => (await umbrel.query('files.list', {path, limit: 10000})).files

	const getDrives = async () =>
		(await umbrel.query('files.externalDevices')).flatMap(({partitions}) =>
			partitions.flatMap(({mountpoints}) => mountpoints.map((path) => ({path, name: path.split('/').pop()}))),
		)

	const findBackups = async (drives) => {
		const backups = []
		for (const drive of drives) {
			if (!(await list(drive.path)).some(({name, type}) => name === BACKUP_FOLDER && type === 'directory')) continue
			for (const {name, path, type, size} of await list(`${drive.path}/${BACKUP_FOLDER}`)) {
				const match = FILE_NAME.exec(name)
				if (!match || type === 'directory' || size > MAX_BYTES) continue
				backups.push({path, drive: drive.name, createdAt: `${match[1]}T${match[2]}:${match[3]}:${match[4]}Z`})
			}
		}
		return backups.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
	}

	const status = async () => {
		const drives = await getDrives()
		const [shares, backups] = await Promise.all([umbrel.query('files.shares'), findBackups(drives)])
		return {drives, backups, shares: shares.map(({path}) => path)}
	}

	const backup = async ({drive, passphrase}) => {
		const {drives, shares} = await status()
		const target = drives.find(({path}) => path === drive)
		if (!target) throw new Error('That drive is not connected. Scan again.')
		if (shares.length === 0) throw new Error('No folders are shared, so there is nothing to back up')
		if (passphrase !== undefined && (typeof passphrase !== 'string' || passphrase.length < MIN_PASSPHRASE)) {
			throw new Error(`Use a passphrase of at least ${MIN_PASSPHRASE} characters`)
		}
		const contents = {format: FORMAT, version: 1, folders: shares}
		if (passphrase) contents.password = await encrypt(await umbrel.query('files.sharePassword'), passphrase)
		const folder = `${target.path}/${BACKUP_FOLDER}`
		await umbrel.mutate('files.createDirectory', {path: folder})
		const stamp = new Date().toISOString().slice(0, 19).replaceAll(':', '-')
		const path = `${folder}/file-sharing-${stamp}Z.json`
		const text = `${JSON.stringify(contents, null, '\t')}\n`
		await umbrel.createFile(path, text)
		if ((await umbrel.readFile(path)) !== text) throw new Error('The backup could not be read back from the drive. Try again.')
		return {path}
	}

	// Anyone can edit a file on a drive, so open only known backups and check them.
	const open = async (path) => {
		const found = (await findBackups(await getDrives())).find((candidate) => candidate.path === path)
		if (!found) throw new Error('That backup is no longer on the drive. Scan again.')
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

	return {status, backup, preview, restore}
}
