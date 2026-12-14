// Rebuilds known-apps.json from a checkout of https://github.com/getumbrel/umbrel-apps
// Usage: node tools/update-known-apps.mjs <path to umbrel-apps>
import {existsSync, readFileSync, readdirSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'

const source = process.argv[2]
const read = (...path) => (existsSync(join(...path)) ? readFileSync(join(...path), 'utf8') : '')
const lines = []
for (const id of readdirSync(source).sort()) {
	// Only apps with this manifest setting can run from an external drive.
	if (!/^\s+dataRoot: *"?data"?\s*$/m.test(read(source, id, 'umbrel-app.yml'))) continue
	const text = read(source, id, 'docker-compose.yml') + read(source, id, 'exports.sh')
	const matches = text.matchAll(/(?:APP_DATA_DIR|EXPORTS_APP_DIR|EXPORTS_APP_DATA_DIR)\}?\/data\/([A-Za-z0-9._-]+)/g)
	// An app that also uses the data folder itself can keep anything there, so its
	// named folders say nothing about whether the data is genuine.
	const usesRoot = /(?:APP_DATA_DIR|EXPORTS_APP_DIR|EXPORTS_APP_DATA_DIR)\}?\/data\/?(?=[:"'\s]|$)/m.test(text)
	const folders = usesRoot ? [] : [...new Set([...matches].map((match) => match[1]))].sort()
	lines.push(`  ${JSON.stringify(id)}: ${JSON.stringify(folders)}`)
}
writeFileSync(new URL('../drive-importer/hooks/app/known-apps.json', import.meta.url), `{\n${lines.join(',\n')}\n}\n`)
console.log(`${lines.length} apps`)
