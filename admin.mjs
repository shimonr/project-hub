// Admin API behind a password: session login, overview data and the script runner.
// Scripts are an allowlist in scripts.json; the browser only picks a script and its
// validated parameters, never a command line.
import { spawn } from 'node:child_process'
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdir, open, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'

const SESSION_DAYS = 30
const COOKIE = 'hub_admin'
const MAX_RUNS = 40
const LOG_CHUNK = 256 * 1024
const RUN_FILES = new Set(['meta.json', 'output.log'])
const ARTIFACT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.csv': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
}
// Artifacts are script output: render them in an opaque sandbox with no scripts,
// so a report can never act with the admin session.
const ARTIFACT_CSP = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:"

export function createAdmin({ root, dataDir, password, githubToken, overview, send }) {
  const runsDir = join(dataDir, 'runs')
  const failures = new Map()
  const active = new Map() // run id -> { child, meta }
  const sha = (s) => createHash('sha256').update(s).digest()
  const sign = (exp) => createHmac('sha256', password).update(`admin-session:${exp}`).digest('hex')

  function json(res, status, body, headers = {}) {
    send(res, status, JSON.stringify(body), { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers })
  }

  function authed(req) {
    const raw = (req.headers.cookie || '').split(/;\s*/).find((c) => c.startsWith(`${COOKIE}=`))
    const [exp, sig] = (raw?.slice(COOKIE.length + 1) || '').split('.')
    if (!exp || !sig || Number(exp) < Date.now()) return false
    const want = Buffer.from(sign(exp))
    const got = Buffer.from(sig)
    return want.length === got.length && timingSafeEqual(want, got)
  }

  function cookie(req, value, maxAge) {
    const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''
    return `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure}`
  }

  function clientIp(req) {
    return (req.headers['x-forwarded-for'] || '').split(',').pop().trim() || req.socket.remoteAddress
  }

  async function readBody(req) {
    let body = ''
    for await (const chunk of req) {
      body += chunk
      if (body.length > 16 * 1024) throw new Error('body too large')
    }
    return body ? JSON.parse(body) : {}
  }

  async function login(req, res) {
    const ip = clientIp(req)
    const f = failures.get(ip)
    if (f && f.until > Date.now() && f.count >= 5) {
      return json(res, 429, { error: `Too many attempts. Try again in ${Math.ceil((f.until - Date.now()) / 60000)} min.` })
    }
    const { password: given = '' } = await readBody(req)
    if (!timingSafeEqual(sha(String(given)), sha(password))) {
      const next = f && f.until > Date.now() ? f : { count: 0, until: Date.now() + 15 * 60 * 1000 }
      next.count++
      failures.set(ip, next)
      return json(res, 401, { error: 'Wrong password' })
    }
    failures.delete(ip)
    const exp = Date.now() + SESSION_DAYS * 86400 * 1000
    json(res, 200, { ok: true }, { 'Set-Cookie': cookie(req, `${exp}.${sign(exp)}`, SESSION_DAYS * 86400) })
  }

  // ---------- scripts ----------

  async function loadScripts() {
    return JSON.parse(await readFile(join(root, 'scripts.json'), 'utf8')).scripts
  }

  function buildArgs(script, given = {}) {
    const args = script.command.slice(1).map((a) => a.replace('{script}', basename(script.source.path)))
    for (const p of script.params || []) {
      const v = given[p.name] ?? p.default
      if (p.type === 'number') {
        const n = Number(v)
        if (!Number.isInteger(n) || n < p.min || n > p.max) throw new Error(`${p.label}: whole number from ${p.min} to ${p.max}`)
        args.push(p.flag, String(n))
      } else if (p.type === 'choice') {
        if (!p.options.includes(v)) throw new Error(`${p.label}: one of ${p.options.join(', ')}`)
        args.push(p.flag, v)
      }
    }
    return args
  }

  async function github(path, accept) {
    const headers = { accept, 'user-agent': 'project-hub-admin' }
    if (githubToken) headers.authorization = `Bearer ${githubToken}`
    const res = await fetch(`https://api.github.com${path}`, { headers, signal: AbortSignal.timeout(15000) })
    if (!res.ok) throw new Error(`GitHub ${res.status} for ${path}`)
    return res
  }

  // Downloads the script at the newest commit that touched it, so each run records what it ran.
  async function fetchSource({ repo, path, ref = 'main' }) {
    const commits = await (await github(`/repos/${repo}/commits?path=${encodeURIComponent(path)}&sha=${ref}&per_page=1`, 'application/vnd.github+json')).json()
    const commit = commits[0]?.sha || ref
    const code = await (await github(`/repos/${repo}/contents/${path}?ref=${commit}`, 'application/vnd.github.raw')).text()
    return { code, commit, message: commits[0]?.commit?.message?.split('\n')[0] }
  }

  async function readMeta(id) {
    return JSON.parse(await readFile(join(runsDir, id, 'meta.json'), 'utf8'))
  }

  async function writeMeta(meta) {
    await writeFile(join(runsDir, meta.id, 'meta.json'), JSON.stringify(meta))
  }

  async function listRuns() {
    let ids = []
    try {
      ids = (await readdir(runsDir)).sort().reverse()
    } catch {}
    const runs = []
    for (const id of ids) {
      try {
        runs.push(await readMeta(id))
      } catch {}
    }
    return runs
  }

  async function startRun(scriptId, params) {
    const script = (await loadScripts()).find((s) => s.id === scriptId)
    if (!script) throw new Error('Unknown script')
    const args = buildArgs(script, params)
    const runs = await listRuns()
    if (runs.some((r) => r.scriptId === scriptId && r.status === 'running')) throw new Error(`${script.name} is already running`)

    const id = `${new Date().toISOString().replace(/[-:.]/g, '').slice(0, 15)}-${randomBytes(3).toString('hex')}`
    const dir = join(runsDir, id)
    await mkdir(dir, { recursive: true })
    const meta = { id, scriptId, script: script.name, params, args, status: 'running', startedAt: Date.now() }
    await writeMeta(meta)
    const log = createWriteStream(join(dir, 'output.log'))

    const finish = async (status, exitCode = null) => {
      active.delete(id)
      Object.assign(meta, { status, exitCode, finishedAt: Date.now(), durationMs: Date.now() - meta.startedAt })
      meta.files = (await readdir(dir)).filter((f) => !RUN_FILES.has(f) && f !== basename(script.source.path))
      await new Promise((r) => log.end(r))
      await writeMeta(meta)
    }

    ;(async () => {
      try {
        log.write(`$ fetching ${script.source.repo}/${script.source.path}\n`)
        const src = await fetchSource(script.source)
        Object.assign(meta, { commit: src.commit, commitMessage: src.message })
        await writeMeta(meta)
        await writeFile(join(dir, basename(script.source.path)), src.code)
        log.write(`$ commit ${src.commit.slice(0, 7)}${src.message ? ` · ${src.message}` : ''}\n$ ${script.command[0]} ${args.join(' ')}\n\n`)
      } catch (err) {
        log.write(`! ${err.message}\n`)
        return finish('failed')
      }
      // Scripts get the hub's environment without its own secrets.
      const { ADMIN_PASSWORD, GITHUB_TOKEN, ...env } = process.env
      const child = spawn(script.command[0], args, { cwd: dir, env: { ...env, PYTHONUNBUFFERED: '1' }, stdio: ['ignore', 'pipe', 'pipe'] })
      active.set(id, { child, meta })
      child.stdout.pipe(log, { end: false })
      child.stderr.pipe(log, { end: false })
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        child.kill('SIGTERM')
        setTimeout(() => child.kill('SIGKILL'), 5000).unref()
      }, (script.timeoutSeconds || 300) * 1000)
      child.on('error', (err) => log.write(`! ${err.message}\n`))
      child.on('close', (code, signal) => {
        clearTimeout(timer)
        const status = meta.stopped ? 'stopped' : timedOut ? 'timeout' : code === 0 ? 'ok' : 'failed'
        log.write(`\n$ exit ${code ?? signal}\n`)
        finish(status, code)
      })
    })().catch((err) => console.error('run failed:', err))

    // Keep the newest runs only.
    for (const old of runs.slice(MAX_RUNS - 1)) {
      if (old.status !== 'running') await rm(join(runsDir, old.id), { recursive: true, force: true })
    }
    return meta
  }

  async function runLog(id, offset) {
    try {
      const file = await open(join(runsDir, id, 'output.log'))
      try {
        const { size } = await file.stat()
        const length = Math.max(0, Math.min(LOG_CHUNK, size - offset))
        const { buffer } = await file.read(Buffer.alloc(length), 0, length, offset)
        return { text: buffer.toString('utf8'), offset: offset + length, size }
      } finally {
        await file.close()
      }
    } catch {
      return { text: '', offset, size: 0 }
    }
  }

  // Runs that were in flight when the hub restarted can never finish.
  async function markInterrupted() {
    for (const run of await listRuns()) {
      if (run.status === 'running') await writeMeta({ ...run, status: 'interrupted', finishedAt: run.finishedAt || Date.now() })
    }
  }
  markInterrupted().catch(() => {})

  // ---------- routes ----------

  return async function handleAdmin(req, res, url) {
    const path = url.pathname.slice('/api/admin'.length)
    if (req.method === 'POST') {
      // CSRF: JSON bodies need a CORS preflight cross-site, and the cookie is SameSite=Strict.
      const origin = req.headers.origin
      if (!String(req.headers['content-type']).startsWith('application/json')) return json(res, 415, { error: 'JSON only' })
      if (origin && new URL(origin).host !== req.headers.host) return json(res, 403, { error: 'Cross-origin request' })
    }
    if (path === '/login' && req.method === 'POST') return login(req, res)
    if (path === '/logout' && req.method === 'POST') return json(res, 200, { ok: true }, { 'Set-Cookie': cookie(req, '', 0) })
    if (path === '/session') return json(res, 200, { authenticated: authed(req) })
    if (!authed(req)) return json(res, 401, { error: 'Sign in first' })

    if (path === '/overview' && req.method === 'GET') return json(res, 200, await overview())

    if (path === '/scripts' && req.method === 'GET') {
      const scripts = (await loadScripts()).map(({ command, ...s }) => s)
      return json(res, 200, { scripts, runs: await listRuns() })
    }

    let m = /^\/scripts\/([\w-]+)\/run$/.exec(path)
    if (m && req.method === 'POST') {
      try {
        const { params } = await readBody(req)
        return json(res, 200, await startRun(m[1], params))
      } catch (err) {
        return json(res, 400, { error: err.message })
      }
    }

    m = /^\/runs\/([\w-]+)$/.exec(path)
    if (m && req.method === 'GET') {
      try {
        const meta = await readMeta(m[1])
        return json(res, 200, { ...meta, log: await runLog(m[1], Math.max(0, Number(url.searchParams.get('offset')) || 0)) })
      } catch {
        return json(res, 404, { error: 'No such run' })
      }
    }

    m = /^\/runs\/([\w-]+)\/stop$/.exec(path)
    if (m && req.method === 'POST') {
      const run = active.get(m[1])
      if (!run) return json(res, 409, { error: 'Run is not active' })
      run.meta.stopped = true
      run.child.kill('SIGTERM')
      setTimeout(() => run.child.kill('SIGKILL'), 5000).unref()
      return json(res, 200, { ok: true })
    }

    m = /^\/runs\/([\w-]+)\/files\/([\w.-]+)$/.exec(path)
    if (m && req.method === 'GET' && !RUN_FILES.has(m[2])) {
      const file = join(runsDir, m[1], m[2])
      try {
        if (!(await stat(file)).isFile()) throw new Error()
        const type = ARTIFACT_TYPES[extname(file)]
        return send(res, 200, await readFile(file), {
          'Content-Type': type || 'application/octet-stream',
          'Content-Security-Policy': ARTIFACT_CSP,
          'Cache-Control': 'no-store',
          ...(type ? {} : { 'Content-Disposition': `attachment; filename="${m[2]}"` }),
        })
      } catch {
        return json(res, 404, { error: 'No such file' })
      }
    }

    json(res, 404, { error: 'Not found' })
  }
}
