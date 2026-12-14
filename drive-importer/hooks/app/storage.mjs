// Small JSON files that survive a restart. Without a folder, as in some tests,
// they live in memory only.
import {readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'

export function createStorage(folder) {
	const memory = new Map()
	return {
		read(name) {
			if (!folder) return structuredClone(memory.get(name) ?? null)
			try {
				return JSON.parse(readFileSync(join(folder, `${name}.json`), 'utf8'))
			} catch {
				return null
			}
		},
		write(name, value) {
			if (!folder) return void memory.set(name, structuredClone(value))
			const path = join(folder, `${name}.json`)
			// Rename into place, so a power cut never leaves half a file.
			writeFileSync(`${path}.tmp`, JSON.stringify(value), {mode: 0o600})
			renameSync(`${path}.tmp`, path)
		},
		remove(name) {
			memory.delete(name)
			if (folder) rmSync(join(folder, `${name}.json`), {force: true})
		},
	}
}
