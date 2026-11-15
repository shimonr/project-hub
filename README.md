# Project Hub

A landing page to show off, open and monitor every project, with live health checks.

- `public/` is the site: plain HTML, CSS and JS, with no build step.
- `public/projects.json` defines every project: copy, stats, links, pipeline stage and the environments to monitor.
- `server.mjs` is a Node server with no dependencies. It serves `public/` and runs the monitor:
  - Every environment's health URL is checked each minute. Uptime history is kept for 7 days in `DATA_DIR/history.json`.
  - Live metrics, such as Yoga DB's pose counts, are refreshed every 10 minutes.
  - GitHub stats (commits, languages, last push) are refreshed hourly. Set `GITHUB_TOKEN` to raise the rate limit.
  - Everything is served at `GET /api/status`.

Without the server, for example on static hosting, the page falls back to browser probes. These show reachability and latency, but no versions, uptime history or GitHub stats.

## Admin workbench: /admin

https://shimonr.com/admin is a password-protected dashboard for day-to-day use. It works on phones too.

- **Projects**: every project's live status, stage, latency, 24 h uptime, last push and CI result, with short links. Tap a project to see per-environment stats: uptime bars, latency, build, first byte, page weight and compression, assets, TLS certificate days left, protocol, security headers, title and meta tags, and the server header. A repo panel shows the last commit, latest CI run, open issues and PRs, and languages. Page probes run every 10 minutes.
- **Vitals**: the host VM's load, memory and disk with recent sparklines, plus uptime and the hub's own memory. Inside the container, `/proc`, load and disk describe the host.
- **Scripts**: runs allowlisted scripts from `scripts.json` with live output, a stop button, run history and report files. Each run downloads the script from GitHub at the newest commit that touched it and records that commit. The browser picks only a script and validated parameters, never a command line. Runs are kept in `DATA_DIR/runs` (newest 40).

The password is `ADMIN_PASSWORD`, `work` by default in `deploy/compose.yml`. To change it, set the `HUB_ADMIN_PASSWORD` repository secret and redeploy. Sessions last 30 days. Changing the password signs out every session. After 5 wrong attempts from one IP, login is locked for 15 minutes. Without `ADMIN_PASSWORD`, the admin API is disabled.

To add a script, add an entry to `scripts.json` with its GitHub `source`, a `command` (`{script}` is the downloaded file), and `params` (`number` with `min`/`max`, or `choice` with `options`). The image includes Python 3 with the `oci` SDK. Scripts run in the run's own directory, and files they write there show up as links. Scripts get the hub's environment without `ADMIN_PASSWORD` or `GITHUB_TOKEN`.

### OCI Always Free check

This runs [shimonr/misc/oracle-free-tier](https://github.com/shimonr/misc/tree/main/oracle-free-tier) on the server with instance-principal auth, so the VM needs no keys. Set this up once in the OCI console:

1. In **Identity → Domains → Default → Dynamic groups**, create `free-tier-check` with the rule `instance.id = '<OCID of shimon-oracle-host-1>'`.
2. Add a policy in the root compartment:
   ```
   Allow dynamic-group free-tier-check to inspect all-resources in tenancy
   Allow dynamic-group free-tier-check to inspect resource-availability in tenancy
   Allow dynamic-group free-tier-check to read metrics in tenancy
   Allow dynamic-group free-tier-check to read usage-report in tenancy
   Allow dynamic-group free-tier-check to read buckets in tenancy
   ```

Until then, an `instance_principal` run waits on the metadata service and stops at its 300-second timeout. Use the stop button to end it sooner.

## Run locally

```bash
ADMIN_PASSWORD=work node server.mjs   # Node 20+, then open http://localhost:8080 and /admin
```

## Add or update a project

Edit `public/projects.json`:

- `stage` is an index into `stages`, from `0` (Concept) to `4` (Live).
- Projects at the last stage appear as featured cards and in the live monitor. Earlier stages appear under "Up next".
- When a project ships, add its `environments` with `health` URLs, add a `screenshot`, and set `stage` to `4`.

## Deploy on the Oracle server

`deploy/deploy.sh` uploads the site to `/opt/apps/hub` over SSH and starts it with Docker Compose. The server's shared `caddy-docker-proxy` picks up the container from its labels and issues HTTPS. Don't restart `proxy-caddy-1`, because every site goes through it.

The site is served at https://shimonr.com. `www.shimonr.com` and the old `hub.129-159-8-242.sslip.io` address redirect there. DNS is on Cloudflare: `A` records for `shimonr.com` and `www` point at `129.159.8.242`, set to "DNS only" so Caddy can issue the certificates.

```bash
ORACLE_HOST=129.159.8.242 ORACLE_SSH_KEY="$(cat ~/.ssh/hub_deploy)" ./deploy/deploy.sh
```

### Automatic deploys from GitHub

`.github/workflows/deploy.yml` runs `deploy.sh` on every push to `main`. It needs these repository secrets (Settings → Secrets and variables → Actions):

| Secret | Value |
| --- | --- |
| `ORACLE_HOST` | `129.159.8.242` |
| `ORACLE_USER` | `ubuntu` |
| `ORACLE_SSH_KEY` | a private key whose public half is in the server's `~/.ssh/authorized_keys` |
| `ORACLE_KNOWN_HOSTS` | optional: output of `ssh-keyscan 129.159.8.242`, to pin the server's identity |
| `HUB_GITHUB_TOKEN` | optional: a fine-grained GitHub token with read-only Contents, passed to the hub as `GITHUB_TOKEN` for GitHub stats. Add read-only Actions and Pull requests for CI and PR counts on private repos in /admin |
| `HUB_ADMIN_PASSWORD` | optional: password for /admin; `work` when unset |

Optionally set the repository variable `HUB_HOST` to serve the hub on another hostname.
