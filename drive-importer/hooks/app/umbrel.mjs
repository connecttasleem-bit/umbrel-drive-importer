// A small client for Umbrel's own API. It never stores the password.
import http from 'node:http'

export class Umbrel {
	#token = null
	#cookie = null

	constructor(baseUrl) {
		this.baseUrl = baseUrl
	}

	get signedIn() {
		return this.#token !== null
	}

	// The session, so it can outlive a restart when the person asked for that.
	get session() {
		return this.signedIn ? {token: this.#token, cookie: this.#cookie} : null
	}

	set session(session) {
		this.#token = session?.token ?? null
		this.#cookie = session?.cookie ?? null
	}

	// node:http has no response timeout, which matters because installs are slow.
	#request(method, path, {body, contentType, bearer = true} = {}) {
		return new Promise((resolve, reject) => {
			const headers = {Accept: 'application/json'}
			if (this.#token && bearer) headers.Authorization = `Bearer ${this.#token}`
			if (this.#cookie) headers.Cookie = this.#cookie
			if (body !== undefined) {
				headers['Content-Type'] = contentType
				headers['Content-Length'] = Buffer.byteLength(body)
			}
			const request = http.request(new URL(path, this.baseUrl), {method, headers}, (response) => {
				const chunks = []
				response.on('data', (chunk) => chunks.push(chunk))
				response.on('error', reject)
				response.on('end', () => {
					const text = Buffer.concat(chunks).toString()
					let json = null
					try {
						json = JSON.parse(text)
					} catch {}
					resolve({status: response.statusCode, headers: response.headers, json, text})
				})
			})
			request.on('error', () => reject(Object.assign(new Error('Could not reach Umbrel'), {unreachable: true})))
			request.end(body)
		})
	}

	#unwrap({status, json}, path) {
		if (status === 401 || json?.error?.data?.code === 'UNAUTHORIZED') {
			const wasSignedIn = this.signedIn
			this.#token = this.#cookie = null
			throw Object.assign(new Error(json?.error?.message || 'Sign in again'), {signedOut: wasSignedIn})
		}
		// Umbrel puts a code in front of some messages. Show only the sentence.
		if (json?.error) throw new Error(json.error.message?.replace(/^\[[\w-]+\]\s+/, '') || `Umbrel rejected ${path}`)
		if (!json?.result) throw new Error(`Unexpected reply from Umbrel (${status})`)
		return json.result.data
	}

	async query(path, input) {
		const search = input === undefined ? '' : `?input=${encodeURIComponent(JSON.stringify(input))}`
		return this.#unwrap(await this.#request('GET', `/trpc/${path}${search}`), path)
	}

	async mutate(path, input) {
		const options = {contentType: 'application/json', body: JSON.stringify(input ?? {})}
		return this.#unwrap(await this.#request('POST', `/trpc/${path}`, options), path)
	}

	async signIn(password, totpToken) {
		this.#token = this.#cookie = null
		const response = await this.#request('POST', '/trpc/user.login', {
			contentType: 'application/json',
			body: JSON.stringify({password, ...(totpToken ? {totpToken} : {})}),
		})
		const token = this.#unwrap(response, 'user.login')
		const cookie = (response.headers['set-cookie'] ?? [])
			.map((value) => value.split(';')[0])
			.find((value) => /UMBREL_BROWSER_SESSION/.test(value))
		if (!cookie) throw new Error('Umbrel did not start a session')
		this.#token = token
		this.#cookie = cookie
	}

	async signOut() {
		if (this.signedIn) await this.mutate('user.logout').catch(() => {})
		this.#token = this.#cookie = null
	}

	async readFile(path) {
		// Downloads refuse the normal token. They take the session cookie together
		// with a separate token in the address, as umbrelOS's own pages do.
		const token = await this.query('user.getHttpApiToken')
		const search = new URLSearchParams({path, token})
		const response = await this.#request('GET', `/api/files/download?${search}`, {bearer: false})
		if (response.status !== 200) throw new Error(`Could not read ${path}`)
		return response.text
	}

	// Creates a file. Umbrel refuses if something is already at that path.
	async createFile(path, contents) {
		const response = await this.#request(
			'POST',
			`/api/files/upload?collision=error&path=${encodeURIComponent(path)}`,
			{contentType: 'application/octet-stream', body: contents},
		)
		if (response.status !== 200) throw new Error(response.json?.error || `Could not create ${path}`)
	}
}
