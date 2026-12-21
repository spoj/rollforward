# Deploying on two hosts

rollforward runs on one host and the browser service ([spoj/rollforward-browser](https://github.com/spoj/rollforward-browser)) on another. Both sit on the company's private network: people reach rollforward over HTTPS, and nothing needs to reach either host from the internet. The VPN trial adds an optional third service, each deployment's own [rollforward-tunnel](https://github.com/spoj/rollforward-tunnel), not part of the shared browser service. This page goes in the order you work in, and links the READMEs rather than repeating them.

## What to ask for

- **Two Linux VMs** with systemd and rootless podman, such as Ubuntu 24.04 LTS or RHEL 9:
  - **rollforward:** about 2 GB for each run at once, plus the 6 GB kept free (`RF_MIN_FREE_GB`), so 32 GB and 8 vCPUs for about ten at once; 200 GB of disk.
  - **browser:** 4 vCPUs, 8 GB and 50 GB: a browser is capped at 2 GB, and idles at about 0.2 GB.
- **A DNS name and a TLS certificate** for rollforward, or a place behind the company's reverse proxy.
- **Routes out of the rollforward host:**
  - the model's API (`openrouter.ai`), for runs, and Exa's (`api.exa.ai`), for runs' web search;
  - Microsoft (`login.microsoftonline.com` and `graph.microsoft.com`);
  - the package registries and GitHub that runs install from (`rf egress add HOST` adds hosts);
  - the browser host's port, and, for the VPN trial, this deployment's tunnel API.

  If traffic out must go through a proxy, say so before you start: runs' own connections don't use one yet.
- **Routes out of the browser host:**
  - the websites people sign in to, such as the ERP and the portals, and their sign-on and page dependencies; for the VPN trial, the public gateways' SAML sign-in pages and the tunnel service's proxy;
  - `raw.githubusercontent.com` over HTTPS for the default threat blocklist, or the hosts of the URLs set in `BROWSER_BLOCKLISTS`. This blocklist fetch is browser host → GitHub raw; it does not use rollforward's run egress permissions.
- **An app registered in Entra ID** ([system.md](system.md), Access), with an admin's consent to its delegated Graph permissions.
- **A model API key** for OpenRouter, and one for Exa if runs are to search the web.
- **Deployment services,** if needed: run each beside the server on a private, firewalled HTTP link, then `rf connection set NAME service --url http://HOST:PORT --paths 'AP/,GL/2026/' --key KEY`; its bearer key and streaming HTTP contract are in [system.md](system.md#connections).

## The browser host

1. Give the service a user of its own, with lingering on (`loginctl enable-linger USER`), and install Node 26 and rootless podman. Then follow its README's Run, as a systemd user service. Website sign-ins and admin host probes need `rollforward-browser >= v0.4.0` (open sign-in sessions, ceiling enforcement, `POST /v4/sessions`, `except`, `GET /capabilities` and `GET /blocked`): update the browser service before rollforward.
2. Follow its README's "On a host of its own":
   - `BROWSER_HOST` is the host's private address;
   - a firewall lets only the rollforward host reach `BROWSER_PORT`;
   - TLS, or a private link such as WireGuard.
3. Leave `BROWSER_BLOCKLISTS` at its default, `https://raw.githubusercontent.com/hagezi/dns-blocklists/main/wildcard/tif.medium-onlydomains.txt`, or set it in the browser service's environment to a whitespace-separated list of reachable text-file URLs, one domain per line. The service loads them at startup and every 24 hours; a domain covers its subdomains. With no successful load yet, open sign-ins and `GET /blocked?host=HOST` answer 503; a failed refresh keeps the previous list. Ordinary, host-bounded browsers are unaffected. Check `/blocked` from the rollforward host with its client key before trying a sign-in.

## The tunnel service, optional

Only deployments trialling VPNs need this piece. Deploy a browser-service release that supports `site.via` before enabling it. Give it a user of its own, on the rollforward host or a host of its own, never shared between deployments: rollforward deletes every tunnel on it at startup. Follow the tunnel service's README's Run: Node 26, rootless podman, its image and a systemd user service with lingering on. There is no updater or published image; build its image and restart to change it. Each tunnel is capped at 256 MB. The trial is Fortinet SAML only, and has not been tested against a real FortiGate ([system.md](system.md), VPNs).

Keep its API and CONNECT proxy separate:

- **rollforward host → tunnel API:** allow only the rollforward host to `TUNNEL_HOST:TUNNEL_PORT` (default port 8798). Set `RF_TUNNEL_URL` to that API's http(s) address and `RF_TUNNEL_KEY` to its `TUNNEL_KEY`; every API call carries that bearer key, including creation with the gateway cookie.
- **browser host → tunnel proxy:** allow only the browser host to `TUNNEL_PROXY_HOST:TUNNEL_PROXY_PORT` (default port 8799). Set `RF_TUNNEL_PROXY` on rollforward to the proxy's http(s) address as the browser host reaches it. Each CONNECT carries a per-tunnel bearer token, not the service key; the browser service receives it only as a generic upstream proxy's token and knows nothing of VPNs.
- **tunnel host → public VPN gateways:** allow TCP to the gateways' configured ports. Neither rollforward nor the browser service runs a VPN client or gains a VPN route; the browser host reaches the public gateway directly for SAML sign-in, then the website's own-domain traffic goes through the proxy.

Encrypt both inter-service links: use WireGuard or Tailscale, or keep the listeners on loopback behind TLS-ending reverse proxies. The proxy frontend must forward HTTP CONNECT, not just ordinary HTTP. Set `TUNNEL_HOST` and `TUNNEL_PROXY_HOST` to private interfaces only for the encrypted private-link case; use `NODE_EXTRA_CA_CERTS` on the rollforward and browser hosts for a private CA on those links. Neither port is for people or the public internet. From the rollforward host, `curl -fsS -H "authorization: Bearer $RF_TUNNEL_KEY" "$RF_TUNNEL_URL/tunnels"` answers `[]` on a fresh service.

Without `RF_TUNNEL_URL`, the feature stays absent. With it, start the tunnel API before rollforward, which deletes every tunnel on it as it starts; if it is down, rollforward logs that and starts anyway, with VPNs failing until it answers. Admins must explicitly opt each person in with `rf can vpn EMAIL|GROUP,...`, even themselves; configuration and admin role alone expose no VPN controls. Tunnels and their credentials are memory-only, lost on restart, with no VPN-specific scheduled sign-in, reconnect or keepalive. An ordinary website keepalive may use an already connected tunnel and keep it active, never reconnect it. People connect on demand before using a website set to that VPN.

## The rollforward host

Run the image under podman, as a systemd service. The image is the agent image, the runs' userland ([agent/](../agent)), with the server on it, and an update is a rebuild and a restart. Running without Docker (README) would instead give each run a memory cap of its own and seal the keys to the TPM, and updates come by themselves; its runs use the same agent image, which CI publishes.

1. Give the service a user of its own, with lingering on, and install rootless podman. Check out a tagged commit of this repo, and build the agent image, then the server's on it: `podman build -t rollforward-agent agent && podman build -t rollforward .`.
2. Make an empty data folder, `~/rollforward-data`.
3. Write `~/.config/rollforward.env` with:
   - `OPENROUTER_API_KEY`, and, optionally, `OPENROUTER_FALLBACK_KEY`, a second OpenRouter key calls go with while the first has under `RF_KEY_SWITCH_USD` (50) left (docs/system.md, Keys), `EXA_API_KEY` for runs' web search, and `RF_LOW_CREDIT_USD` only to change the $50 low-credit warning threshold (or 10% of the key's limit) shown to admins;
   - the `RF_OIDC_*` lines and `RF_PUBLIC_URL` ([system.md](system.md), Access);
   - `RF_ADMINS`, the first admins;
   - `RF_BROWSER_URL` and this server's `RF_BROWSER_KEY`, matching the browser service's `BROWSER_KEY` or one entry in its `BROWSER_KEYS`;
   - `RF_TUNNEL_URL`, `RF_TUNNEL_KEY` and `RF_TUNNEL_PROXY`, only for the optional tunnel service above;
   - `RF_SIGNIN_S` only to change the 600-second website and VPN sign-in window; the page shows its countdown;
   - `RF_MAX_UPLOAD_MB` only to change the 2048 MB an upload holds at most;
   - `RF_SANDBOX_RO`, only if runs should read folders besides their data, such as a read-only mount of a file share.
   - `RF_RUN_TASKS` (2048), `RF_RUN_FILE_GB` (16) and `RF_RUN_CPUS` (2), only to change each run's cap on processes and threads, on one file's size in GB, and on the cores it uses; the host needs Linux 5.14 or later, which counts a run's processes apart from the server's.

4. Install the unit, then run `systemctl --user daemon-reload && systemctl --user start rollforward`:

       # ~/.config/containers/systemd/rollforward.container
       [Container]
       Image=localhost/rollforward
       ContainerName=rollforward
       PublishPort=127.0.0.1:8780:8780
       Volume=%h/rollforward-data:/data
       EnvironmentFile=%h/.config/rollforward.env
       PodmanArgs=--init --memory=48g --pids-limit=65536 --security-opt=unmask=/proc/*
       StopTimeout=20

       [Service]
       Restart=always

       [Install]
       WantedBy=default.target

   `--memory` caps all runs together, below the host's memory; `--pids-limit` is above `RF_MAX_RUNS` (20) runs of `RF_RUN_TASKS` (2048) each, so a run that forks all it may leaves the server room; `unmask=/proc/*` lets bubblewrap sandbox each run; `StopTimeout=20` lets a stop wait the 10 s it gives what runs had sent to be answered, where podman would kill it at 10 s.
5. Put HTTPS in front, such as Caddy:

       rollforward.example.com {
           tls /etc/caddy/rollforward.crt /etc/caddy/rollforward.key
           reverse_proxy 127.0.0.1:8780
       }

   A proxy that buffers, such as nginx, needs `proxy_buffering off` for the page's live updates and `client_max_body_size 0` for uploads. nginx also passes websockets, which the live view of a website's sign-in uses, only when told: `proxy_http_version 1.1`, `proxy_set_header Upgrade $http_upgrade` and `proxy_set_header Connection "upgrade"`.

**Where the image can't be built,** such as on a host whose filter blocks Debian's mirrors, run the server as [system.md](system.md)'s Without Docker says, as a systemd user service of the same user. The host's own programs don't matter to runs, whose userland is the agent image, never the host's:

- Node 26 beside the system's, such as in `/opt/node-v26`, bubblewrap, GNU tar and util-linux's `flock`; no zstd, Python or LibreOffice.
- `npm ci --omit=dev`, then `/opt/node-v26/bin/node scripts/agent.ts`, which unpacks the agent image the checkout runs, CI's `agent-<id>` prerelease, into `.agent/<id>` (about 720 MB to fetch, 2.5 GB unpacked).
- The unit `~/.config/systemd/user/rollforward.service` has `WorkingDirectory=%h/rollforward`, `ExecStart=/opt/node-v26/bin/node --env-file=%h/.config/rollforward.env src/server.ts %h/rollforward-data 8780` and `Restart=always`; `systemctl --user set-property rollforward-runs.slice MemoryMax=24G CPUQuota=600%` caps all runs together, here leaving two of eight cores to the server and the host. Runs' CPU and disk limits need the user manager to have those controllers: `cat /sys/fs/cgroup/user.slice/user-$(id -u).slice/user@$(id -u).service/cgroup.controllers` lists `cpu` and `io`, or a root drop-in, `/etc/systemd/system/user@.service.d/delegate.conf` with `[Service]` and `Delegate=cpu cpuset io memory pids`, adds them.

## Guard and repeat pilots

Start with the pilots off. Drain and stop the old server before backing up the full data root. Keep the old binaries, configuration and keys available separately. No storage conversion is required. Verify sign-in, ordinary work and recovery with the new version before enabling any pilot.

**Before changing modes:** check effective API modes, including series and workspace overrides, and website enrollment separately. No migration or new vote is required for a current standing instruction the worker can verify in the owner's words. Do not import old threads as rules. Stage 2 may lack the context the worker has: an advisory denial in observe can become a real refusal under enforcement. Test enforced API jobs with their usual owner instructions and decision history. An uninspectable condition (including an attachment to a required post) or over-budget history can hold the whole instance; another approval cannot clear that hold. Also verify actual refreshed scopes on an authorized test account, including a read-only Databricks query if used. Missing or unrecognized scope can block a POST even for a read.

These are independent controls:

- **Browser.** Upgrade the browser service first; verify authenticated v5 and audit retrieval on a disposable site. Start with one catalogue name in `RF_BROWSER_GUARD` in [observe mode](execpolicy.md#browser-sessions), no read exceptions and an explicit `browser-guard` grant to one owner. This affects that owner's runs on the site, not just one series. Observation can send evidence to the configured judge and incur cost. It cannot protect a live change. Before enforcement check redaction, false blocks, whole-job time, audit, disconnects, manual takeover and the fresh protected session. Leave any uncertain job out.
- **Repeat.** An explicit `repeat-approval` grant is **owner-wide**: it allows recording general rules for eligible enforced destinations, not just the structured pilot. Review all the owner's enforced Graph workloads first: even a workbook POST that appears read-only needs proof on runs with this grant. For the [weekday draft](system.md#repeat-approvals) additionally set `RF_REPEAT_DRAFT_TRIAL` to exact comma-separated `series:owner-email` pairs, enforce API checks with a judge and verify the selected mailbox and actual Mail.ReadWrite scopes. Do not add Send for this test. Recording an instruction is not a schedule.
- **[Existing Graph draft send](execpolicy.md#graph-existing-draft-send-evidence-trial).** Separate from creating an unsent draft. Leave `RF_EXECPOLICY_GRAPH_DRAFT_SEND_TRIAL` unset unless explicitly trialling the two extra reads on one exact pair with enforcement and delegated read/send access. The read evidence is about addresses, not body or attachments. Neither pilot grants Microsoft permissions. Check the [judge disclosure and limits](execpolicy.md) before enabling.

**Rollback or switching back to observe.** Stop new work first. A missing repeat record in a worker's current list cannot distinguish a stopped, expired or unavailable rule from one that never existed. Reconcile older standing instructions against the owner's latest limits before resuming affected jobs. End manual sessions, drain, confirm outstanding audits and reconcile uncertain changes with the destination. Keep the v5 service until recovery is complete. Stop repeat rules while the owner still has access. Revoke pilot grants and remove opt-ins before rolling back; do not leave affected jobs running without their checks. Older versions ignore these protections. Disabling a pilot or reverting code does not undo a site action, draft or Close. Use the durable Close event, not just a Git snapshot name, to determine whether a period closed.

**Restore.** Use the same or a compatible newer server. Restore offline with runs and schedules held; keep repeat grants disabled even if present in the backup. Include each series' `repeats.json`, `repeat-history/` and `repeat-attempts/` and the instance logs and Git data. Stopping a rule does not erase its history. An older copy may reinstate a stopped rule or lose a spent attempt. Reconcile newer changes and markers, owner intent, mailbox contents, browser actions and schedules since the backup **before** restarting affected work. If uncertain, leave rules off and do not retry that local day's draft. A restored audit cannot establish that nothing happened later.

## Deferred Close compaction

Admins can grant `defer-close-compaction` to named owners with `PUT /capabilities` (`{"cap":"defer-close-compaction","add":["owner@example.test"]}`). Admin status alone does not enable it. Removing the grant restores mandatory compaction for subsequent closes, not for periods already closed. No data conversion is needed. Allow extra room for repositories to retain loose objects, separate packs and unreachable data until maintenance. A new pack needs space alongside the old packs while it is built.

To compact later, pause the updater, drain and stop the server and take a consistent backup of the full data root, including `series/` and its hidden `.git/` directories. Keep the keys separately as below; `.rf-backups/` is not a backup of the instances. As the service user, run `node scripts/compact.ts "$DATA_ROOT" INSTANCE_ID`. It checks the store without repairing it, accepts only a closed instance with a recorded commit in its Git history, checks the repository before and after, and repacks without expiring objects or reflogs. It does not write the instance's files or event history. There is no queue or automatic retry. An error exits nonzero and names the problem: resolve it and rerun (or use the backup if the history is damaged). If the store needs recovery, let the server repair it, then drain, stop and retry. Do not force Git through a lock.

The server creates a missing data root private to the service user (`0700`); it does not change permissions on an existing root. The server (including startup repair and `--verify-only`) and the compact command take the same exclusive `flock` on the data-root **directory**. Git writers keep that lease until they exit, including after their parent is killed. Use `flock -n "$DATA_ROOT" COMMAND ...` for stopped file-copy backups and restores on that root too; a busy lock means do not copy. Take the lock on any destination root before restoring into it. Do not replace the root directory itself while using its lock. External tools that ignore the lock and older servers are not protected: stop them or exclude them from the maintenance window. Live file-by-file copying is not a consistent backup, even without deferred compaction. Schedule backups and restores separately from compaction, and verify a restored copy before resuming service.

## Keys, backups and updates

- **People's rf,** `@rfany/rf`, is published by CI from a tag whose `cli/package.json` version npm doesn't have yet, to `next` for a `Manual:` release or `latest` otherwise. npm's trusted publisher is this repository's `ci.yml`, so no npm token is kept.
- **Keys:** `.rf/session.key` signs sessions, and `.rf/seal.key` encrypts everyone's logins. Back up the data folder nightly without them, and keep a copy of both elsewhere. Without seal.key, people sign in to their logins again.
- **Ordinary compatible production releases deploy by themselves:** `scripts/update.ts` runs every 15 minutes as a per-user systemd timer (below). For v0.7.0, follow Updating to v0.7.0 below.
- **Updates:** `podman kill --signal=SIGUSR2 rollforward` drains the container first; for the native service, use `systemctl --user kill --kill-whom=main --signal=SIGUSR2 rollforward` instead (the container unit's MainPID is its monitor, not Node). In either case, `GET /drained` answering 200 once the runs going end; then check out the next tag, rebuild, and `systemctl --user restart rollforward`. A restart without the drain cuts the runs going, whose cost so far is recorded. They carry on only with captured and current autonomous consent, unless an Interrupt or authority change holds them.
- **Updates without the image** come by themselves: `scripts/update.ts` moves the checkout to the newest GitHub Release `vX.Y.Z`, which CI makes from a tag, once every check on its commit has passed, and only while the checkout sits exactly on a release tag: a push to main alone deploys nothing. It first fetches what the release installs, its packages into npm's cache and its agent image, unpacked beside the one running if its id is new, while the server runs on, so a failure there, as without the network, changes nothing and the next tick tries again; then it drains the server (`SIGUSR2`, polling `GET /drained` up to `RF_DRAIN_MIN`, 15 minutes by default, 0 skipping it, each probe bounded to 2 seconds or the remaining wait; if the updater dies before the stop, the server's own `RF_DRAIN_MIN` deadline ends the drain so runs aren't left waiting, and an older server without `/drained` isn't signalled), stops the server, cutting whatever runs still go, moves the checkout, installs what changed from that cache (`npm ci`), starts the server, keeping only the agent image it runs and the one before (one it can't remove, as one a stray mount holds, it leaves and says so), and goes back by itself if the server doesn't answer within 5 minutes, never trying that release again; if going back fails too, it starts the server as the checkout is, so it never stays stopped. What waited during the drain starts after the restart, and runs the stop cut carry on only with captured and current autonomous consent, unless an Interrupt or authority change holds them. A checkout on no release tag, as after a person's fix by hand, stops updates until one is checked out again. A tag whose message has a line starting `Manual:` (which makes a prerelease) stops automatic updates for a person to deploy by hand; one with `Urgent:` skips the drain and cuts the runs going at once. A release's number says how it goes back: a patch, `0.5.1` after `0.5.0`, drops in, an older server reading all it writes, so going back needs nothing; a minor, `0.6.0`, writes what an older server misreads or needs something of whoever runs the host, an environment variable, a key changed or a newer browser service, which its tag's message and Rolling back say; 1.0 waits. It asks GitHub without a token, so every 15 minutes, as a timer of the same user:

       # ~/.config/systemd/user/rollforward-update.service
       [Service]
       Type=oneshot
       WorkingDirectory=%h/rollforward
       Environment=PATH=/opt/node-v26/bin:/usr/local/bin:/usr/bin
       ExecStart=/opt/node-v26/bin/node --env-file=%h/.config/rollforward.env scripts/update.ts http://127.0.0.1:8780/
       TimeoutStartSec=3h

       # ~/.config/systemd/user/rollforward-update.timer
       [Timer]
       OnBootSec=5min
       OnUnitActiveSec=15min

       [Install]
       WantedBy=timers.target

  The updater loads the same `rollforward.env` as the server so `RF_DRAIN_MIN` agrees. Existing updater units, including production's, need the `--env-file` argument above and `systemctl --user daemon-reload` before changing that limit; a checkout update alone does not change a unit. With neither configured, both default to 15 minutes.

  Then `systemctl --user enable --now rollforward-update.timer`; `journalctl --user -u rollforward-update` shows what it did. It restarts the server as above; `OnCalendar=*-*-* 02:00` in place of the two lines above updates at night only.

## Rolling out period-close

The release does not turn this on. No migration, scheduling changes, or notices are automatic. Only the current series owner can Close; the pilot changes what their Close does, not who can do it.

1. At release, use the admin tree (`GET /api`, or `rf ls --json` for status and `rf wakes --json` for schedules) to recount the open instances with schedules targeting their instance IDs. Include paused schedules and schedules set by other people. Group by current owner and series, keeping series-target schedules and already-pending rollovers separate. Don’t reuse an earlier list.
2. Before any grant, send a targeted **Series Note** to each affected series of that owner. Name the instance and schedules that will stop on Close, including paused ones, and explain that they won’t carry forward. If the work still needs to run, it can be scheduled on the series or explicitly on another open instance. No acknowledgement is needed when stopping is right. Series Notes start no run and raise no Waiting notice.
3. Recheck that the notices cover the owner and each series being enabled, including any changes since the count. Only list notified series in `RF_PERIOD_CLOSE_SERIES` (exact existing IDs separated by commas; no wildcards; read at startup). A blank list, a malformed entry or an unknown ID disables the whole pilot. Grant the named owners `rf can period-close --add EMAIL`, using individual addresses, not groups, even for admins. Both the series ID and its current owner’s explicit grant are required. A transfer to a pilot owner cannot enable an unlisted series; before transferring a listed series, verify notice coverage for the incoming owner or take it off the list first. Leave already-pending rollovers and their requests for their owners to resolve.
4. Verify the allowlist and `rf can period-close`. The page’s Close confirmation shows the effects; `rf close` won’t perform a pilot Close with effects that need review. To stop the pilot, remove the affected series IDs and restart, or remove an owner with `rf can period-close --remove EMAIL`. That changes future closes, not schedules already ended or rollovers already waiting. If a Close was interrupted, restart on this release to replay its recorded schedule decision before downgrading. A confirmation already open in a browser is refused by the older server: reload the page and review Close again. Remove pilot configuration and grants before rolling back if they should not apply when this code is deployed again.

## Upgrading to v0.15.1 (Manual)

`v0.15.1` is a `Manual:` release: it replaces per-person `people/*/websites.json` definitions and LLM host-vetting with an admin-managed deployment website catalog (`.rf/websites.json`), reusable host packs (`.rf/host-packs.json`), deployment disallow ceiling rules (`.rf/disallow.json`), user website proposals (`.rf/website-requests.json`), `login.site` / `login.legacyHeader` bindings, and `grant.catalogSite` bindings. Because the tag carries a `Manual:` line, automatic updates pause until an operator performs this offline cutover.

### Pre-cutover checks (while v0.14.x is running)

1. **Upgrade and verify `rollforward-browser >= v0.4.0` first:**
   - From the rollforward host, verify `/capabilities` reports `auditV2 >= 2`, `seal: true`, `ceiling: true`, and `sessionsV4: true`:

         curl -fsS -H "authorization: Bearer $RF_BROWSER_KEY" "$RF_BROWSER_URL/capabilities"

   - Do not cut over if `ceiling` or `sessionsV4` is absent or false: `v0.15.1` refuses to open website sign-in, probe, or VPN sessions until the browser service advertises both.
2. **Check host disk headroom:** run `df -h` on the volume holding `DATA_ROOT` and your backup target so the stopped pre-cutover backup and migration writes cannot hit `ENOSPC`.
3. **Stage `v0.15.1` and review your curated website plan:**
   - Prepare the `v0.15.1` checkout and agent image (or container image) beside `v0.14.x`, keeping the `v0.14.x` checkout intact for rollback.
   - Prepare a reviewed `curated-plan.json` (version `1` schema with `sites` and `recordMappings`, keeping `allowUnmapped: false` and `allowOriginChange: false` globally) consolidating drifted personal URLs, removing overbroad wildcards, and applying host packs (`entra-sso`, `office-cdn`, `google-fonts`, `oracle-sso`, or custom `hostPacks`).

### Offline stopped-data migration

1. **Pause updates, drain, and stop `v0.14.x`:**
   - Disable the updater timer and stop any running update job:

         systemctl --user disable --now rollforward-update.timer
         systemctl --user stop rollforward-update.service

   - Drain the server (`SIGUSR2` → wait for `GET /drained` to return 200), then stop `rollforward`. Verify zero active server or updater processes remain (`server.pid` exited) before continuing; `scripts/migrate-websites.ts --apply` refuses to run while a live `server.pid` is present.
2. **Take a consistent stopped backup of `DATA_ROOT`:**
   - Back up the stopped `DATA_ROOT` (including `.rf/`, `people/`, `series/`, `session.key`, and `seal.key`) to a separate directory or archive before modifying anything. Keep this snapshot untouched for rollback.
3. **Run the curated dry-run preflight:**

       node scripts/migrate-websites.ts "$DATA_ROOT" --curated curated-plan.json --dry-run

   - Dry-run validates every curated slug, URL, host pattern, host pack, and mapping rule without writing any file, and checks every active series `web:<handle>` selection against `logins.json`, approved workspace grants, and non-empty `.sealed` files (0 `series.json` edits and 0 AES-GCM re-seals).
   - **Fail-closed drift guard:** if any personal record in `people/*/websites.json`, any live `approved`/`pending` grant, or any active series `web:<handle>` does not resolve through `recordMappings` (for example, a user added a new website between planning and cutover), `--dry-run` exits non-zero and names every unmapped entry. Update `curated-plan.json` and re-run `--dry-run` until it exits `0` with `0` errors.
4. **Apply the curated migration:**

       node scripts/migrate-websites.ts "$DATA_ROOT" --curated curated-plan.json --apply

   - Writes follow the crash-safe atomic order (`.rf/grants.json` → `.rf/people/*/logins.json` → `.rf/host-packs.json` → `.rf/websites.json` last, via `.tmp` + `fsync` + rename under an exclusive `.rf/migrate-websites.lock`). Existing `people/*/websites.json` files are left untouched.
   - Re-running `--apply` after an interruption completes remaining files without `--force`; re-running after completion reports `ALREADY COMPLETE`.
5. **Read-only smoke check with `--verify-only`:**
   - Start `v0.15.1` on loopback with `--verify-only` appended after the port (with the same keys and environment):

         node --env-file="$HOME/.config/rollforward.env" src/server.ts "$DATA_ROOT" 8780 --verify-only

   - Using an existing authenticated token, verify `GET /me` (`version: "v0.15.1"`, `verifyOnly: true`, expected `hostPacks`), `GET /api/status` (`running: []`), `GET /api` (all active series present), and `GET /logins` (stamped `site` bindings). Note that `--verify-only` answers `503` to writes and to `/websites`, `/grants`, and `/logins/sites` so no live mutation or integration call can occur.
6. **Start `v0.15.1` and re-enable updates:**
   - Stop the `--verify-only` process, point `rollforward` at the `v0.15.1` checkout without `--verify-only`, and start `rollforward`.
   - Verify `GET /me` (without `verifyOnly`), `GET /websites`, `GET /grants`, and `GET /logins/sites?person=...` on representative users, plus a live page load under **Logins → Websites**.
   - Re-enable the updater timer: `systemctl --user enable --now rollforward-update.timer`.
   - After activation is verified, promote the matching `@rfany/rf` CLI release to `latest` from an authenticated npm workstation if needed.

### Rolling back from v0.15.1

- Stop `rollforward-update.timer` and stop `rollforward`.
- If rolling back **before** `v0.15.1` accepted live writes (for example, after a failed `--verify-only` check), restore the stopped pre-cutover snapshot (or remove `.rf/websites.json` and `.rf/host-packs.json` and restore `.rf/grants.json` and `.rf/people/*/logins.json` from the backup; untouched `people/*/websites.json` remains intact) and start `v0.14.x`.
- If rolling back **after** `v0.15.1` accepted live writes, preserve the `v0.15.1` data directory for inspection and restore the **full** stopped pre-cutover backup (`.rf/`, `people/`, `series/`, and keys) before starting `v0.14.x`. Do not point `v0.14.x` at a post-write `v0.15.1` data root without restoring the backup.

## Upgrading to v0.13.0 (Manual)

`v0.13.0` is a `Manual:` release: it upgrades the on-disk layout to **Storage v2** (`AUTHORITY_FORMAT` `version: 2`, `minReader: "0.13.0"`, moving `instances/<id>/` into `series/<sid>/content/<label>/` and `series/<sid>/deleted/<id>/`, moving `series/<sid>/notes/` to `series/<sid>/content/.notes/`, writing authoritative `events/<id>/meta.json`, and mounting `series/<sid>/.pylib` at `/pylib`), freezes closed instances (renaming a closed instance returns 409), and replaces `abandon`/`correct` with free-text post-close outcomes (`POST /api/instances/:id/outcome`, `rf outcome`). Because the tag carries a `Manual:` line, automatic updates pause until an operator performs this manual cutover. Do not point `v0.13.0` at a v1 data root, or `v0.12.x` at a converted v2 copy.

### Pre-cutover checks (while v0.12.x is running)

1. **Check for hardcoded `.pylib` paths:** `.pylib` moves out of `/work/<workspace>/<series>/.pylib` to `/pylib` (`PYTHONPATH=/pylib`, `PIP_TARGET=/pylib`). Grep live skills and active instance `working/` scripts/process files for `../.pylib` or `/.pylib` references so they can be updated if needed.
2. **Prepare the v0.13.0 checkout and agent image** (or container image) beside the running v0.12.x deployment, keeping the v0.12.x checkout intact for rollback.

### Offline stopped-copy migration

1. **Pause updates, drain, and stop v0.12.x:**
   - Stop the updater timer and any active update job: `systemctl --user disable --now rollforward-update.timer && systemctl --user stop rollforward-update.service`.
   - Drain the server (`SIGUSR2` → wait for `GET /drained` to return 200), then stop `rollforward`. Keep all writers stopped until cutover or rollback completes.
2. **Make an isolated stopped copy (`COPY`) of `DATA_ROOT` (`ORIGINAL`):**
   - Copy `ORIGINAL` to a separate directory `COPY` on a single filesystem (preserving owner, permissions, and keys; use reflink copy where supported, never hard links to `ORIGINAL`). Leave `ORIGINAL` completely untouched as the rollback snapshot.
3. **Dry-run preflight and review legacy abandoned instances:**

       node scripts/migrate-storage-v2.ts "$ORIGINAL" "$COPY" --dry-run

   - Preflight verifies that `ORIGINAL` and `COPY` are distinct directories on one filesystem with no nested mountpoints, no symlinks on metadata, no `.tmp/` entries, no stale `.git/*.lock` files, no `.git/{objects/info/alternates,config,gitdir}` references to `instances/`, valid v1 `.rf/tree.json` and metadata/logs, and valid unique `folderName()` labels for every non-deleted instance.
   - **Review the full list of legacy `abandoned` instances printed by `--dry-run`.** In v0.13.0, legacy abandoned instances move into `content/<label>/` and become readable alongside closed instances (`delete` is the only hiding primitive). If any legacy abandoned instance contains sensitive material that should stay hidden, start `v0.12.x` on `ORIGINAL`, delete those instances with `rf delete` or **Delete…**, stop `v0.12.x` again, discard `COPY`, and re-copy from `ORIGINAL`.
4. **Apply the migration to `COPY`:**

       node scripts/migrate-storage-v2.ts "$ORIGINAL" "$COPY" --apply

   - There is **no resume state**. If `--apply` fails or is interrupted at any point, delete `COPY` completely and start again from a fresh copy of `ORIGINAL`.
   - On success, `instances/` is removed, every series has `content/<label>/`, `content/.check/working/` (`0555`), `content/.notes/` (if notes existed), `deleted/<id>/` (if any deleted holes existed), `events/<id>/meta.json`, untouched git-clean closed repos, and `.rf/tree.json` at `version: 2, minReader: "0.13.0", state: "complete"`.
5. **Read-only smoke check with `--verify-only`:**
   - Start `v0.13.0` pointing at `COPY` with `--verify-only` appended after the port (with the same keys and environment). In `v0.13.0`, `--verify-only` is strictly read-only: it never writes, truncates, or repairs, and exits non-zero if any startup repair would be needed.
   - With an existing authenticated admin token, verify `GET /me` (`version: "v0.13.0"`, `verifyOnly: true`), `/api`, `/api/status`, closed instances, outcomes, and `rf pull` using `@rfany/rf@0.21.0`.
6. **Cutover and CLI promotion:**
   - Stop the `--verify-only` process, point the service at `COPY` without `--verify-only`, and start `v0.13.0`.
   - Verify `GET /me` reports `v0.13.0` without `verifyOnly`, check a live page load and an instance view, then re-enable `rollforward-update.timer`.
   - After activation is verified, promote `@rfany/rf@0.21.0` to `latest` from an authenticated npm workstation (`npm dist-tag add @rfany/rf@0.21.0 latest`).

### Rolling back from v0.13.0

- Stop the updater timer and stop the `v0.13.0` service.
- Keep `COPY` preserved for inspection (do not overwrite `ORIGINAL`).
- Point the service back at the untouched `ORIGINAL` `DATA_ROOT` and check out `v0.12.x` (with its matching keys and environment), then start `rollforward` and verify `/me`.
- If `@rfany/rf@0.21.0` was already promoted to `latest`, restore the previous `0.20.x` `latest` dist-tag so clients match `v0.12.x`.

## Going back past v0.9.0

v0.9.0 migrates `.rf/wakes.json` to `version: 2` (storing an explicit per-wake `request: true | false` flag and stripping legacy `authority`/`initiator` snapshots), after backing up `.rf/` on startup. Rolling back to v0.8.13 is degraded, not seamless:

- v0.8.13 treats migrated owner-side schedules (which no longer carry `authority`) as unauthorized, so each due occurrence becomes a request and one-offs are consumed.
- v0.8.13's `DELETE /api/wakes/:id` allows the original setter (`from === by`) to cancel a migrated owner-side schedule because `!wake.authority`.
- Wakes created during a rollback window on v0.8.13 lack the per-wake `request` boolean; on re-upgrade to v0.9.0+, `migrateWakes()` fails closed and converts unmarked or credential-broadening wakes to `request: true`.
- If a user is signed out on v0.8.13 during a rollback (which bumps `epoch` without writing `revoked_epoch`), re-upgrading to v0.9.0+ fences fresh Entra Bearer JWT admission for that user at the reactivation timestamp so pre-rollback JWTs cannot be replayed.
- To restore pre-upgrade schedule state cleanly, stop the server and restore the pre-upgrade `.rf/` backup before starting v0.8.13.

## Updating to v0.8.0

This is a `Manual:` release: the message store changes on disk. Do not point v0.8.0 at the old data, or v0.7.x at converted data. Keep the old checkout and a recoverable backup of the complete original data root and both keys, including keys supplied by systemd. From the reviewed release, run `node scripts/migrate-skills.ts --check "$ORIGINAL"` as the service user to list retired verbs and preview the exact file diffs without writing. The native preflight puts this report in its root-only `skills-plan.log`. Review it on the host before running `--execute`; the diffs may contain skill content. The converter rewrites supported run commands as new live skill versions by `rf v0.8.0 migration`. Fix unresolved usages through the normal skill publication process before cutover. Review dynamically assembled commands separately; the check does not run skill code. v0.7.9 does not accept `rf ask --sign-off`: for approval, change it to `rf propose` on v0.7.9, which migrates to `rf comment . --propose`; for a question, use `rf ask`, which migrates to `rf comment . --ask`. The converter does not make that choice. Historical versions and instance `working/process.md` are not rewritten. Agents update their process files using the old commands' replacement hints.

For the native service under UID 8004 at `/u01/rollforward/rollforward`, use the reviewed [cutover script](../scripts/cutover-v0.8.0.sh). After staging the approved tag, run `--preflight PIN COPY_PARENT AUTH_JSON PULL_PATH` as root. It checks the old unit, CLI and sample download, and verifies a real reflink to `COPY_PARENT` with enough disk blocks and inodes for the copy metadata, converter and startup backup. It does not drain, stop, change the checkout or pause the updater. `--execute` repeats these checks, then checks the stopped tree for escaping links, nested mounts and external Git metadata immediately before reflink-copying it, without a full-copy fallback. The stopped original is the rollback backup. An existing admin CLI credential works; normal old/live reads may check provider credit and leave bearer-use records, unlike verification.

The native proxy can stay up. Warn users and choose a quiet window: v0.7.9 still accepts writes during drain. In verification, requests reaching the server can only read with their existing access; writes, sign-in and upgrades receive 503. There is downtime during stops and starts. The 20-minute approval window is a maximum, not a delay; activate immediately after review or abort. Do not have other processes write the data or manage the unit during cutover. The steps below are the equivalent manual procedure for other deployments.

1. Stop the update timer; check that no update job is running. Check that the checkout is clean and the tag includes the deployed commit. Use the native or container drain above. Stop the server only after `/drained` returns 200. Keep writers stopped, including clients and admin scripts, until verification is complete.
2. Copy the stopped data root to a **separate directory** on the production host, preserving owner, permissions and any keys. Do not use hard links to the original. Keep `.rf`, the instance repositories and series directories. Check free space first. As the service user, run against the copy from the new checkout (using its Node 26):

       node scripts/migrate-messages.ts --stopped-copy "$COPY" --source "$ORIGINAL" --dry-run
       node scripts/migrate-messages.ts --stopped-copy "$COPY" --source "$ORIGINAL" --apply
       node scripts/migrate-messages.ts --stopped-copy "$COPY" --source "$ORIGINAL" --dry-run

   Progress and the skill version plan go to standard error; standard output is one JSON count report. Review the counts and planned skill versions against the old root. Stop on any refusal; do not hand-fill a gap or restart on an incomplete conversion. The final dry run must say `already converted`. A failed partial conversion is discarded and started again on a fresh stopped copy.
3. Point the service at the converted copy, with the same keys and environment, and append `--verify-only` after the port in the new `src/server.ts` command. This startup binds only to loopback, does not recover runs, start scheduled work, or contact the browser, tunnelling, index or model services. It refuses sign-in exchanges and all HTTP writes. Use an existing authenticated token from the copied data to check `GET /me` (`version: "v0.8.0"`, `verifyOnly: true`), `/api/status`, conversation links, Notes, Waiting, and `rf pull` with `@rfany/rf@0.20.0`. Verify the converter's projection counts. Use `@rfany/rf@0.19.2` with v0.7.9 and pin `@rfany/rf@0.20.0` after cutover.
4. On a verification failure, stop the verification service, keep the converted copy for inspection, and restart the old checkout on the untouched original. Verify authenticated `/me` again. If verification passes, stop the verification service, remove only the `--verify-only` argument and restart on the converted copy to activate it. Verify `/me` again and restore the updater timer to its previous state. Activation can run due work and make outward changes. If anything fails after activation, keep the updater paused, preserve both roots, and agree on how to reconcile new work before rolling back. Never copy converted logs over old ones.
5. Only after v0.8.0 is active and authenticated `/me` reports `v0.8.0` without `verifyOnly`, promote the CLI from an authenticated npm operator workstation:

       npm view @rfany/rf dist-tags --json   # record the previous latest first
       npm dist-tag add @rfany/rf@0.20.0 latest

   The controller does not publish or use npm credentials. Before activation, tell clients to stay on 0.19.2; 0.20.0's write routes require the new server. If returning to v0.7.9 after promotion, pin clients to 0.19.2 and restore the previous `latest` as needed.

## Updating to v0.7.0

Release v0.7.0 with a `Manual:` line in the tag message so the updater stops for a person to deploy it.

1. Stop the updater timer and any running update job: `systemctl --user disable --now rollforward-update.timer` and `systemctl --user stop rollforward-update.service`. Keep all writers stopped during conversion.
2. Drain the server as above, wait for `/drained` to return 200, then stop it: `systemctl --user stop rollforward`.
3. Back up the complete data folder and both keys, `session.key` and `seal.key`, including their recoverable credential sources if supplied by systemd. Retain the old checkout, environment and agent image.
4. Convert a **copy** of the data with a one-off hand conversion outside this repository. Write the `.rf/tree.json` envelope and every series' `series.json` exactly as [Stored data in system.md](system.md#storage) specifies. Decide each series' owner by hand: by default whoever shared it, else whoever runs its latest open instance, else whoever ran its latest instance, with the logins they last ticked there and autonomous on, as wakes ran before. A person decides series with mixed or departed runners; leave the rest without an owner for a workspace manager to choose. Review pending wakes, requests and continuations against that authority. Leave the original data untouched.
5. Start v0.7.0 on the converted copy, with its matching clients, and verify it works. Startup refuses legacy or incomplete authority before writing or recovering runs.
6. Re-enable the updater timer: `systemctl --user enable --now rollforward-update.timer`.

To roll back, stop the updater and server, preserve the converted copy and any new work, and start the old checkout on the **untouched original** with its matching keys and environment. Never start old code on converted data.

The admin skill shell also requires explicit selection: `node --env-file=.env src/cli.ts DATA_ROOT try --as EMAIL --logins '["OFFER"]' -- COMMAND`, or `--logins '[]'` for none. EMAIL must be an enabled admin; its immutable synthetic run identity and selected offers are not inferred from instance history.

## Upgrading to v0.12.0

- **Browser service floor:** deploy `rollforward-browser >= v0.3.1` **before** upgrading `rollforward` to `v0.12.0`. When `RF_BROWSER_URL` is set, startup probes `GET /capabilities` and refuses to start if `auditV2 < 2` or `seal` is absent.
- **Manifest layout:** `v0.12.0` runs a one-shot startup migration moving `.rf/browser-manifests/<id>.json` into `.rf/browser-manifests/<inst>/<id>.json`. Back up `.rf/browser-manifests/` before upgrading if you may roll back to `v0.11.x`.
- **Execution policy config and modes:** `.rf/execpolicy.json` is validated strictly at startup (and on `SIGHUP`) against `{ mode, decide? }` — check that no unknown keys remain before upgrading. `mode: "shadow"` now blocks Stage-1 `deny` and `requireApproval` writes while running Stage 2 asynchronously on `escalate` (see [execpolicy.md](execpolicy.md)). Plain canonical SHA-256 digests replace keyed HMACs, invalidating undecided prior execpolicy proposals and unused approvals.

## After updating past v0.3.19

- **Rotate** `OPENROUTER_API_KEY`, `OPENROUTER_FALLBACK_KEY`, `RF_BROWSER_KEY`, with the browser service's matching `BROWSER_KEY` or `BROWSER_KEYS` entry, and `RF_OIDC_CLIENT_SECRET`: before it, a run could read them in the server's environment, at `/proc/1/environ` in its sandbox.
- **`EXA_API_KEY` is optional:** without it, runs omit Exa web search.

## Rolling back

**Direct series routing.** On the first writable start, the server saves the worker configurations, creation template and every series' weights together in `.rf/tree.json`. It copies each series' previous effective weights from the v0.22–v0.24 policy, even for archived work, and sets the creation template to the old Standard weights. It leaves `.rf/model-policy.json` and old priority fields in place for rollback. Check the [routing API](routing.md) after upgrading. A damaged legacy table is not overwritten; repair it through `PUT /routing`. A fresh installation without that file imports `RF_MODEL` and `RF_THINKING` once (by default `openrouter/anthropic/claude-opus-5.5` and `high`). Keep model, provider and thinking flags out of `RF_PI_ARGS`.

Before rolling back to a tiered release, pause the updater and check the old policy and series priorities: the older server uses those, not direct weights. On re-upgrade, existing direct weights resume. Series created during rollback can have no weights. Their routing row reads `null`; explicitly supply their weights before resuming work. A run missing a row uses the stock worker with status `invalid`, not the current template. For a routing-only rollback on the new release, restore a saved table after reconciling newer series IDs, or set every row and the template to `{"main":1}`.

**Earlier releases.** v0.22.0 first imported deployment settings into `.rf/model-policy.json`. The earlier `.rf/routing.json` pilot rules and grants are ignored and left in place.

On v0.22–v0.24 only, revert a split by saving 100% Main in every tier. To roll back the server to v0.21.1, pause the updater, check the old deployment settings and ensure any old pilot is inactive before restarting. That version ignores the new file and the optional series tier field, and resumes its old settings and grants. Leave the new file in place for re-upgrade.

Going back to a version from before service connections, deleting instances, and rejecting and withdrawing asks:

- **Stop the updater's timer** while you go back, so it doesn't bring the release back meanwhile.
- **Remove every `service` connection first,** with `rf connection remove NAME`. An older server doesn't know the type, exits as it starts, and restarts into the same exit.
- **Don't delete an instance, or add a service connection, until this release has settled.** An older server answers `GET /api` with 500 once one instance is deleted, as its tombstone has no `create` entry, so the page, `rf ls`, `rf waiting`, `rf show` and `rf wakes` fail for admins and that workspace's people.
- **Going back past assign, list first what it changed,** from `~/rollforward-data`: the instances with an `assign` entry, `grep -l '"op":"assign"' instances/*/log.jsonl`, and the requests to wake an instance, `jq '.requests | map_values(select(.target))' .rf/wakes.json`. An older server ignores `assign` entries, so each such instance's runner reverts to whoever had it before, whose logins its runs then use, and misreads a request with a `target` as one to start an instance of that label, whose Start fails as the instance exists: drop those with `rf request drop ID` first, and after going back have each assigned person take their instance over again.
- **Going back past `v0.6.0` (failed/aborted run holds), review open candidate instances whose last run failed or stopped,** from `~/rollforward-data`: `for d in instances/*; do if [ -f "$d/screen.json" ] && jq -e '.status=="open"' "$d/screen.json" >/dev/null && jq -se 'map(select(.op=="run" or .op=="done")) | last | select(.op=="run" or .error or .aborted)' "$d/log.jsonl" >/dev/null; then echo "$d"; fi; done`. In `v0.6.0`, a failed or aborted run leaves unread work held until a person acts; `v0.5.0` and earlier treat unread work past the last `done.seen` boundary as cut work to resume on startup, and can start a fresh run on downgrade unless those candidates are reviewed and closed or abandoned first (or kept on `v0.6.0+`).
- **Expect on an older version:** proposals rejected, and questions and proposals withdrawn, show as waiting again, and Close lists them as asks to accept; its `rf site set` drops a website's profile and its VPN, `via`.

## Check

1. `podman logs rollforward` says `rollforward on`. Without the `RF_OIDC_*` lines and `RF_PUBLIC_URL` it doesn't start, and says which are missing.
2. From the rollforward host, `curl -fsS -H "authorization: Bearer $RF_BROWSER_KEY" "$RF_BROWSER_URL/sessions"` answers `[]`, and `curl -fsS -H "authorization: Bearer $RF_BROWSER_KEY" "$RF_BROWSER_URL/blocked?host=example.com"` answers a host-to-boolean map, not 503.
3. Sign in at `RF_PUBLIC_URL` as one of `RF_ADMINS`, and make a workspace. With its +, start a task with an explicit credential selection and comment "Reply OK". This makes a paid model call.
4. Under Logins, Connect Microsoft 365.
5. Add a deployment website to the catalog as an admin (`POST /websites` or `rf site add`, with any needed host packs or explicit hosts; a directly reached internal host must first be allowed by an admin, [system.md](system.md), Hosts). Under Logins, Websites, sign in to that website before the countdown ends and save the login.
6. Ask to use that account in the workspace: as yours, it's approved at once. Have someone who doesn't own it ask there too, and under Waiting on you check whose account it is and any client-VPN disclosure, then approve its use. Runs stay bounded to the catalog website's configured hosts and deployment disallow ceiling.
7. For the VPN trial, explicitly grant yourself `vpn`, add a definition with `rf vpn add NAME fortinet HOST:PORT`, with `--servercert pin-sha256:HASH` where the gateway's certificate isn't publicly trusted, as a refused Connect's error names it, connect under Logins, VPN · Trial, and set your website with `rf site set SITE --via NAME`. Without a live tunnel its browser must ask you to connect first, not go direct. Confirm a person without the capability, even an admin, has no VPN controls and gets 404 from `/vpns`.
