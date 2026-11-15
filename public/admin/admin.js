// Admin workbench: project status, per-page stats, server vitals and the script runner.
const $ = (s, el = document) => el.querySelector(s)
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])

let data = null
let scripts = { scripts: [], runs: [] }
let selectedRun = null
let logOffset = 0
let pollTimer = null
const open = new Set(JSON.parse(localStorage.getItem('admin.open') || '[]'))

async function api(path, body) {
  const res = await fetch(`/api/admin${path}`, {
    method: body ? 'POST' : 'GET',
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
    cache: 'no-store',
  })
  const json = await res.json().catch(() => ({}))
  if (res.status === 401 && path !== '/login') showLogin()
  if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`)
  return json
}

// ---------- formatting ----------

function ago(t) {
  if (!t) return '—'
  const s = Math.round((Date.now() - new Date(t).getTime()) / 1000)
  if (s < 60) return `${s}s ago`
  if (s < 3600) return `${Math.floor(s / 60)}m ago`
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`
  return `${Math.floor(s / 86400)}d ago`
}
const dur = (ms) => (ms == null ? '—' : ms < 1000 ? `${ms}ms` : ms < 60000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.floor(ms / 60000)}m ${Math.round((ms % 60000) / 1000)}s`)
const bytes = (n) => (n == null ? '—' : n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : n < 1073741824 ? `${(n / 1048576).toFixed(1)} MB` : `${(n / 1073741824).toFixed(1)} GB`)
const pct = (x) => (x == null ? '—' : `${Math.round(x * 100)}%`)
const uptime = (s) => (s < 3600 ? `${Math.floor(s / 60)}m` : s < 86400 ? `${Math.floor(s / 3600)}h` : `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h`)
const tone = (svc) => (!svc || svc.t === undefined ? 'idle' : svc.ok ? 'ok' : 'bad')

function spark(values, { max, w = 120, h = 28, cls = '' } = {}) {
  const v = values.filter((x) => x != null)
  if (v.length < 2) return `<svg class="spark ${cls}" viewBox="0 0 ${w} ${h}"></svg>`
  const top = max ?? (Math.max(...v) * 1.15 || 1)
  const pts = values.map((x, i) => (x == null ? null : `${((i / (values.length - 1)) * w).toFixed(1)},${(h - 2 - (x / top) * (h - 4)).toFixed(1)}`)).filter(Boolean)
  return `<svg class="spark ${cls}" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none"><polyline points="${pts.join(' ')}" /></svg>`
}

// ---------- vitals ----------

function renderVitals() {
  const h = data.host
  const hist = h.history || []
  const mem = 1 - h.memAvailable / h.memTotal
  const disk = h.diskTotal ? 1 - h.diskFree / h.diskTotal : null
  const cell = (label, value, sub, chart, warn) => `
    <div class="vital ${warn ? 'warn' : ''}">
      <span class="label">${label}</span>
      <span class="value mono">${value}</span>
      <span class="sub">${sub}</span>
      ${chart || ''}
    </div>`
  $('#vitals').innerHTML = [
    cell('load', h.load[0].toFixed(2), `${h.cpus} cpu · ${h.load[1].toFixed(2)} 5m`, spark(hist.map((x) => x.load), { max: h.cpus }), h.load[1] > h.cpus),
    cell('memory', pct(mem), `${bytes(h.memTotal - h.memAvailable)} / ${bytes(h.memTotal)}`, spark(hist.map((x) => x.memUsed), { max: 1 }), mem > 0.85),
    cell('disk', pct(disk), `${bytes(h.diskFree)} free`, spark(hist.map((x) => x.diskUsed), { max: 1 }), disk > 0.85),
    cell('host up', uptime(h.uptime), esc(h.hostname)),
    cell('hub', bytes(h.hubRss), `up ${uptime(h.hubUptime)} · node ${esc(h.node.slice(1))}`),
  ].join('')
}

// ---------- projects ----------

function linkChips(p) {
  const chips = (p.links || []).map((l) => `<a class="chip ${l.primary ? 'primary' : ''}" href="${esc(l.url)}" target="_blank" rel="noopener">${esc(l.label.replace(/^Open /, '').toLowerCase())}</a>`)
  if (p.repo) chips.push(`<a class="chip" href="https://github.com/${esc(p.repo)}/actions" target="_blank" rel="noopener">ci</a>`)
  return chips.join('')
}

function ciBadge(ci) {
  if (!ci) return '<span class="ci none" title="No CI runs">—</span>'
  const state = ci.status !== 'completed' ? 'busy' : ci.conclusion === 'success' ? 'ok' : ci.conclusion === 'skipped' || ci.conclusion === 'cancelled' ? 'idle' : 'bad'
  const glyph = { ok: '✓', bad: '✕', busy: '◌', idle: '–' }[state]
  return `<a class="ci ${state}" href="${esc(ci.url)}" target="_blank" rel="noopener" title="${esc(ci.name)}: ${esc(ci.conclusion || ci.status)} · ${ago(ci.at)}">${glyph}</a>`
}

function kv(rows) {
  return `<dl class="kv">${rows
    .filter(Boolean)
    .map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`)
    .join('')}</dl>`
}

function envCard(svc) {
  const page = data.pages[svc.id] || {}
  const tlsDays = page.tls?.expires ? Math.floor((page.tls.expires - Date.now()) / 86400000) : null
  const secOk = page.security?.filter((s) => s.ok).length
  return `
    <div class="env">
      <div class="env-head">
        <i class="dot ${tone(svc)}"></i>
        <a href="${esc(svc.url)}" target="_blank" rel="noopener">${esc(svc.env)}</a>
        <span class="mono dim">${svc.code ?? svc.error ?? '—'} · ${svc.ms != null ? `${svc.ms}ms` : '—'}</span>
        <a class="mono dim right" href="${esc(svc.health)}" target="_blank" rel="noopener" title="Health endpoint">health ↗</a>
      </div>
      ${spark(svc.latency || [], { w: 300, h: 26, cls: 'wide' })}
      <div class="bars">${(svc.buckets || []).map((b) => `<i class="${b.up == null ? '' : b.up === 1 ? 'ok' : b.up > 0.9 ? 'warn' : 'bad'}" title="${new Date(b.start).toLocaleString()} · ${b.checks} checks"></i>`).join('')}</div>
      ${kv([
        ['uptime', `${svc.uptime24h ?? '—'}% 24h · ${svc.uptime7d ?? '—'}% 7d`],
        ['latency', `${svc.avgMs ?? '—'}ms avg`],
        (svc.version || svc.commit) && ['build', `<span class="mono">${esc(svc.version || '')} ${esc((svc.commit || '').slice(0, 7))}</span>`],
        page.error && ['page', `<span class="bad-text">${esc(page.error)}</span>`],
        page.ttfbMs != null && ['first byte', `${page.ttfbMs}ms · full ${page.totalMs}ms`],
        page.bytes != null && ['page', `${bytes(page.bytes)} · ${esc(page.encoding)}${page.redirects ? ` · ${page.redirects} redirect${page.redirects > 1 ? 's' : ''}` : ''}`],
        page.assets && ['assets', `${page.assets.scripts} js · ${page.assets.styles} css · ${page.assets.images} img`],
        page.tls && ['tls', `<span class="${tlsDays != null && tlsDays < 14 ? 'bad-text' : ''}">${tlsDays ?? '?'}d left</span> · ${esc(page.tls.protocol)} · ${esc(page.tls.alpn || 'http/1.1')} · ${esc(page.tls.issuer || '')}`],
        page.security && ['headers', `<span class="sec">${page.security.map((s) => `<b class="${s.ok ? 'ok' : 'bad'}" title="${s.ok ? 'present' : 'missing'}">${esc(s.name)}</b>`).join('')}</span> <span class="dim">${secOk}/${page.security.length}</span>`],
        page.title !== undefined && ['meta', `${page.title ? `“${esc(page.title)}”` : '<span class="bad-text">no title</span>'} · desc ${page.description ? '✓' : '✕'} · og ${page.ogImage ? '✓' : '✕'} · lang ${esc(page.lang || '✕')}`],
        page.server && ['server', `<span class="mono">${esc(page.server)}</span>${page.cache ? ` · <span class="mono dim">${esc(page.cache)}</span>` : ''}`],
        page.t && ['probed', ago(page.t)],
      ])}
    </div>`
}

function repoCard(p) {
  const gh = data.projects[p.id]?.github
  const r = data.repos[p.id]
  if (!p.repo) return ''
  if (!gh && !r) return `<div class="env repo"><div class="env-head"><span>repo</span><span class="dim mono">${esc(p.repo)} · no data yet</span></div></div>`
  return `
    <div class="env repo">
      <div class="env-head">
        <span>repo</span>
        <a class="mono dim" href="https://github.com/${esc(p.repo)}" target="_blank" rel="noopener">${esc(p.repo)} ↗</a>
        ${r?.private ? '<span class="tag">private</span>' : ''}
      </div>
      ${gh?.languages?.length ? `<div class="langs">${gh.languages.map((l, i) => `<i style="flex:${l.share}" class="l${i}" title="${esc(l.name)} ${l.share}%"></i>`).join('')}</div><div class="dim small">${gh.languages.map((l) => `${esc(l.name)} ${l.share}%`).join(' · ')}</div>` : ''}
      ${kv([
        r?.lastCommit && ['last commit', `<a href="${esc(r.lastCommit.url)}" target="_blank" rel="noopener"><span class="mono">${esc(r.lastCommit.sha.slice(0, 7))}</span> ${esc(r.lastCommit.message)}</a> <span class="dim">${ago(r.lastCommit.date)}</span>`],
        r?.ci && ['ci', `${ciBadge(r.ci)} <a href="${esc(r.ci.url)}" target="_blank" rel="noopener">${esc(r.ci.name)}</a> <span class="dim">${esc(r.ci.conclusion || r.ci.status)} · ${ago(r.ci.at)}</span>`],
        r && ['open', `<a href="https://github.com/${esc(p.repo)}/issues" target="_blank" rel="noopener">${r.openIssues} issues</a> · <a href="https://github.com/${esc(p.repo)}/pulls" target="_blank" rel="noopener">${r.openPrs ?? '?'} PRs</a>`],
        gh && ['commits', `${gh.commits} on ${esc(r?.branch || 'default')} · since ${new Date(gh.createdAt).toLocaleDateString()}`],
      ])}
    </div>`
}

function renderProjects() {
  const q = $('#filter').value.trim().toLowerCase()
  const { config, services } = data
  const projects = [...config.projects].sort((a, b) => b.stage - a.stage)
  const shown = projects.filter((p) => !q || `${p.name} ${p.subtitle} ${p.stack?.join(' ')}`.toLowerCase().includes(q))
  $('#projectCount').textContent = String(projects.length).padStart(2, '0')
  $('#projects').innerHTML = shown
    .map((p) => {
      const envs = services.filter((s) => s.projectId === p.id)
      const prod = envs[0]
      const gh = data.projects[p.id]?.github
      const isOpen = open.has(p.id)
      const state = !envs.length ? 'idle' : envs.every((s) => s.ok) ? 'ok' : envs.some((s) => s.ok) ? 'warn' : envs.some((s) => s.t) ? 'bad' : 'idle'
      return `
      <article class="project ${isOpen ? 'open' : ''} s-${state}" data-id="${esc(p.id)}">
        <button class="row" aria-expanded="${isOpen}">
          <span class="dots">${envs.length ? envs.map((s) => `<i class="dot ${tone(s)}" title="${esc(s.env)}"></i>`).join('') : '<i class="dot idle"></i>'}</span>
          <span class="name"><b>${esc(p.emoji || '')} ${esc(p.name)}</b><small>${esc(p.subtitle || '')}</small></span>
          <span class="stage st-${p.stage}">${esc(config.stages[p.stage])}</span>
          <span class="m lat mono" title="Production latency">${prod?.ms != null ? `${prod.ms}<u>ms</u>` : prod ? '—' : ''}</span>
          <span class="m up mono" title="Uptime 24h">${prod?.uptime24h != null ? `${prod.uptime24h}<u>%</u>` : prod ? '—' : ''}</span>
          <span class="m push mono" title="Last push">${gh ? ago(gh.pushedAt) : '—'}</span>
          <span class="m">${ciBadge(data.repos[p.id]?.ci)}</span>
          <span class="caret" aria-hidden="true">›</span>
        </button>
        <nav class="links">${linkChips(p)}</nav>
        ${isOpen ? `<div class="detail">${envs.map(envCard).join('')}${repoCard(p)}</div>` : ''}
      </article>`
    })
    .join('')
}

function renderHeader() {
  const s = data.services
  const up = s.filter((x) => x.ok).length
  const checked = s.some((x) => x.t)
  const pill = $('#sysPill')
  pill.className = `pill ${!checked ? '' : up === s.length ? 'ok' : up ? 'warn' : 'bad'}`
  pill.querySelector('span').textContent = checked ? `${up}/${s.length} up` : 'checking…'
  $('#foot').textContent = `checks every ${data.intervalSeconds}s · page probes every 10m · data ${ago(data.generatedAt)}`
}

async function loadOverview() {
  $('#refresh').classList.add('spin')
  try {
    data = await api('/overview')
    renderHeader()
    renderVitals()
    renderProjects()
  } catch (err) {
    console.error(err)
  } finally {
    $('#refresh').classList.remove('spin')
  }
}

// ---------- scripts ----------

const runTone = (s) => ({ ok: 'ok', running: 'busy', failed: 'bad', timeout: 'bad', stopped: 'idle', interrupted: 'idle' })[s] || 'idle'

function renderScripts() {
  $('#scriptCount').textContent = String(scripts.scripts.length).padStart(2, '0')
  $('#scripts').innerHTML = scripts.scripts
    .map((s) => {
      const last = scripts.runs.find((r) => r.scriptId === s.id)
      const running = last?.status === 'running'
      const src = `https://github.com/${s.source.repo}/blob/${s.source.ref || 'main'}/${s.source.path}`
      return `
      <form class="script" data-id="${esc(s.id)}">
        <div class="script-head">
          <b>${esc(s.name)}</b>
          <a class="mono dim small" href="${esc(src)}" target="_blank" rel="noopener">${esc(s.source.repo)}/${esc(s.source.path.split('/').pop())} ↗</a>
        </div>
        <p class="dim small">${esc(s.description)}</p>
        <div class="params">
          ${(s.params || [])
            .map((p) =>
              p.type === 'choice'
                ? `<label><span class="label">${esc(p.label)}</span><select name="${esc(p.name)}">${p.options.map((o) => `<option ${o === p.default ? 'selected' : ''}>${esc(o)}</option>`).join('')}</select></label>`
                : `<label><span class="label">${esc(p.label)}</span><input name="${esc(p.name)}" type="number" min="${p.min}" max="${p.max}" value="${p.default}" required /></label>`,
            )
            .join('')}
          <button class="btn primary" type="submit" ${running ? 'disabled' : ''}>${running ? 'running…' : 'run ▸'}</button>
        </div>
        ${s.setup ? `<details class="small dim"><summary>setup</summary>${esc(s.setup)}</details>` : ''}
        ${last ? `<div class="small dim last">last: <i class="dot ${runTone(last.status)}"></i> ${esc(last.status)} · ${ago(last.startedAt)}</div>` : ''}
      </form>`
    })
    .join('')

  $('#runs').innerHTML = scripts.runs.length
    ? `<div class="runs-head label">history</div>${scripts.runs
        .slice(0, 15)
        .map(
          (r) => `
      <button class="run ${r.id === selectedRun ? 'sel' : ''}" data-run="${esc(r.id)}">
        <i class="dot ${runTone(r.status)}"></i>
        <span class="run-name">${esc(r.script)}</span>
        <span class="mono dim">${esc(Object.values(r.params || {}).join(' · '))}</span>
        <span class="mono dim">${ago(r.startedAt)}</span>
        <span class="mono dim">${dur(r.durationMs)}</span>
        <span class="mono ${runTone(r.status)}-text">${esc(r.status)}${r.exitCode != null ? ` ${r.exitCode}` : ''}</span>
      </button>`,
        )
        .join('')}`
    : ''
}

async function loadScripts() {
  try {
    scripts = await api('/scripts')
    renderScripts()
  } catch (err) {
    $('#scripts').innerHTML = `<p class="bad-text small">${esc(err.message)}</p>`
  }
}

function renderConsoleHead(run) {
  const files = (run.files || []).map((f) => `<a class="chip primary" href="/api/admin/runs/${esc(run.id)}/files/${esc(f)}" target="_blank" rel="noopener">${esc(f)} ↗</a>`).join('')
  $('#consoleHead').innerHTML = `
    <i class="dot ${runTone(run.status)}"></i>
    <b>${esc(run.script)}</b>
    <span class="mono dim">${esc(run.status)} · ${new Date(run.startedAt).toLocaleString()} · ${dur(run.durationMs ?? Date.now() - run.startedAt)}${run.commit ? ` · ${esc(run.commit.slice(0, 7))}` : ''}</span>
    <span class="spacer"></span>
    ${files}
    ${run.status === 'running' ? '<button class="btn danger" id="stopRun">stop</button>' : ''}
    <button class="icon-btn" id="closeConsole" aria-label="Close console">✕</button>`
}

async function showRun(id) {
  clearTimeout(pollTimer)
  if (selectedRun !== id) {
    selectedRun = id
    logOffset = 0
    $('#consoleOut').textContent = ''
  }
  $('#console').hidden = false
  const out = $('#consoleOut')
  let run
  try {
    run = await api(`/runs/${id}?offset=${logOffset}`)
  } catch (err) {
    out.textContent += `\n! ${err.message}`
    return
  }
  if (selectedRun !== id) return
  const stick = out.scrollTop + out.clientHeight >= out.scrollHeight - 8
  out.textContent += run.log.text
  logOffset = run.log.offset
  if (stick) out.scrollTop = out.scrollHeight
  renderConsoleHead(run)
  const more = run.log.offset < run.log.size
  if (run.status === 'running' || more) pollTimer = setTimeout(() => showRun(id), more ? 50 : 1000)
  else loadScripts()
}

// ---------- auth ----------

function showLogin() {
  $('#app').hidden = true
  $('#login').hidden = false
  $('#password').focus()
}

async function start() {
  $('#login').hidden = true
  $('#app').hidden = false
  await Promise.all([loadOverview(), loadScripts()])
  const running = scripts.runs.find((r) => r.status === 'running')
  if (running) showRun(running.id)
}

// ---------- events ----------

$('#loginForm').addEventListener('submit', async (e) => {
  e.preventDefault()
  $('#loginError').textContent = ''
  try {
    await api('/login', { password: $('#password').value })
    $('#password').value = ''
    start()
  } catch (err) {
    $('#loginError').textContent = err.message
  }
})

$('#logout').addEventListener('click', async () => {
  await api('/logout', {})
  showLogin()
})
$('#refresh').addEventListener('click', loadOverview)
$('#filter').addEventListener('input', renderProjects)

$('#projects').addEventListener('click', (e) => {
  const row = e.target.closest('.row')
  if (!row) return
  const id = row.closest('.project').dataset.id
  open.has(id) ? open.delete(id) : open.add(id)
  localStorage.setItem('admin.open', JSON.stringify([...open]))
  renderProjects()
})

$('#scripts').addEventListener('submit', async (e) => {
  e.preventDefault()
  const form = e.target
  const params = Object.fromEntries(new FormData(form))
  const def = scripts.scripts.find((s) => s.id === form.dataset.id)
  for (const p of def.params || []) if (p.type === 'number') params[p.name] = Number(params[p.name])
  form.querySelector('button[type=submit]').disabled = true
  try {
    const run = await api(`/scripts/${form.dataset.id}/run`, { params })
    await loadScripts()
    showRun(run.id)
    $('#console').scrollIntoView({ behavior: 'smooth', block: 'nearest' })
  } catch (err) {
    alert(err.message)
    loadScripts()
  }
})

$('#runs').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-run]')
  if (!btn) return
  showRun(btn.dataset.run)
  renderScripts()
})

$('#console').addEventListener('click', async (e) => {
  if (e.target.id === 'stopRun') await api(`/runs/${selectedRun}/stop`, {}).catch((err) => alert(err.message))
  if (e.target.id === 'closeConsole') {
    clearTimeout(pollTimer)
    selectedRun = null
    $('#console').hidden = true
    renderScripts()
  }
})

document.addEventListener('keydown', (e) => {
  if (e.target.matches('input, select, textarea') || e.metaKey || e.ctrlKey || e.altKey) return
  if (e.key === '/') {
    e.preventDefault()
    $('#filter').focus()
  } else if (e.key === 'r') loadOverview()
})

setInterval(() => {
  $('#clock').textContent = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
}, 1000)
setInterval(() => {
  if (!document.hidden && !$('#app').hidden) loadOverview()
}, 30000)

const { authenticated } = await api('/session').catch(() => ({ authenticated: false }))
authenticated ? start() : showLogin()
