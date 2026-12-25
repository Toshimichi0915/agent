# hortus

hortus is a self-hosted, multi-user system for running AI agents. Each agent works in a **workspace** on the host, and every tool call runs inside a throwaway QEMU microVM. A session first runs in **Plan** mode, where it can read and investigate. It switches to **Execution** mode, where it can change things, only after a person approves its plan. Safety classifiers, egress firewall rules and spending limits sit between the agent and anything it can affect.

The package has three programs:

| Program       | Runs on        | What it does                                                                                     |
| ------------- | -------------- | ------------------------------------------------------------------------------------------------ |
| `hortusd`     | the host       | The daemon: HTTP API and web Console, agent engine, VM manager, user-space network stack, SQLite |
| `hortus`      | the host       | Admin CLI. It talks to the local `hortusd` over a Unix socket                                    |
| `hortus-exec` | inside each VM | Guest agent that serves file, shell, browser and git tools to the daemon, SSH channels in a member's SSH sandbox, and web apps and container services in theirs |

The web Console (`web/`, React + shadcn) is where users sign in, manage workspaces, chat with the agent, approve plans and schedules, and set up credentials and connectors. **Search** (`Ctrl+K`) finds pages, past sessions and the documents in data sources they can read, by keyword and by meaning; a document opens in a read-only preview, from which people can start a Plan session about it. **Inbox → Past requests** keeps every request the agent made in their workspaces, with what was asked, what the approver changed, who decided and why.

Members can also open a workspace in their own terminal, code editor or file-transfer app over SSH and SFTP. `hortusd` runs its own SSH server: the user name is the workspace ID and people sign in with the SSH keys they add in the Console. Each person gets a private **SSH sandbox** per workspace, a microVM with the workspace folder at `/workspace`, a home folder of their own that is kept between connections, and none of the workspace's credentials, connectors or data sources.

Workspaces can also run **container services**, such as a PostgreSQL or Redis next to the code that uses them. Workspace Admins add and change them in the Console, or approve what the agent asks for; the same goes for web apps and schedules. Each workspace's services share one **service sandbox**, a microVM that runs them with rootless Podman, keeps their data in **volumes** on a disk image of its own, and has no access to the workspace's files. Execution sessions, web apps, command checks and SSH shells of the same workspace reach a service at `<name>.service.hortus:<port>`; nothing else can. For containers that are needed only for a moment, `docker`, `docker compose` and `podman` work inside Execution and SSH sandboxes, where everything they store is gone when the sandbox stops.

A server without a public address can still be opened from anywhere: `hortusd` connects out to a **relay** on the internet, which passes visitors on to it. See [Reach hortus through a relay](#reach-hortus-through-a-relay).

Design choices made without a person's review, deviations from the spec and known limits are recorded in [DECISIONS.md](DECISIONS.md).

## Requirements

- **Linux on x86_64.** aarch64 is mapped but untested.
- **Node.js 22.19 or newer.** Node runs the TypeScript sources directly, so the server has no build step.
- **pnpm**
- **KVM:** `/dev/kvm` must be readable and writable by the user that runs `hortusd`. Usually that means adding the user to the `kvm` group.
- **QEMU:** `qemu-system-x86_64`
- **virtiofsd** 1.12 or newer
- **`truncate`** (coreutils) and **`mke2fs`** (e2fsprogs)
- **docker or podman**, only to build the VM image
- An API key for at least one LLM provider: **Anthropic** (Messages API), **OpenAI** (Responses or Chat Completions API), or an OpenAI-compatible service such as OpenRouter or Ollama.
- Optional: a **web search service**, which turns on the agent's web search tool: an API key for one of about forty services (Brave Search, Tavily, Exa, Perplexity, OpenAI, Gemini and others), a service that needs no key (DuckDuckGo, Exa's and Parallel's free services), or the address of a server you run (SearXNG, Crawl4AI, 9router)

If something is missing, `hortusd` still starts. It prints `VMs can't start yet: …` for each problem, and sessions can't run until the problems are fixed.

## Quick start

```sh
# 1. Install dependencies and build the Console
pnpm install
pnpm build:web

# 2. Build the guest VM image (kernel, initramfs, root filesystem)
pnpm hortus image build        # same as: node src/cli/main.ts image build

# 3. Start the daemon (keep it running)
pnpm start                      # same as: node src/daemon/main.ts

# 4. In another terminal: create the first System Admin
pnpm hortus init

# 5. Open the Console, sign in, and add an LLM provider and models under Settings → Admin → AI & models
xdg-open http://localhost:7443
```

`pnpm hortus <command>` runs the admin CLI from the repository. To use the `hortusd` and `hortus` commands by name anywhere, link the package globally with `pnpm link --global`. The examples below use `hortus`.

On first start, `hortusd` creates its home directory (`~/.hortus` by default) with a default `hortusd.json`, an encryption master key and the database.

## Admin CLI

`hortusd` must be running for every command except `image build` and `relay ssh`.

| Command                                                                     | Purpose                                                                                                                     |
| --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `hortus init [-u <name>]`                                                   | Create the first System Admin. Prompts for a password of 12 or more characters.                                            |
| `hortus invite create [--role member\|system_admin] [--days 7]`             | Create an invite code. The code is shown once. New users enroll at `<base_url>/enroll?code=…`.                              |
| `hortus user reset-password <username>`                                     | Issue a temporary password (shown once) and sign the user out everywhere.                                                   |
| `hortus provider set <name> [--api <format>] [--base-url <url>] [--[no-]read-pages] [--set <setting=value>]… [--no-key]` | Store an encrypted API key for an LLM provider (`anthropic`, `openai_responses`, `openai_chat`) or a web search service (`search:brave`, `search:tavily`, `search:searxng`, …; `hortus provider set --help` lists them). `--read-pages` lets a service that can read pages (Exa, Jina, Firecrawl, Gemini and others) also read pages that `web_fetch` can't. `--set` gives a service's other settings, such as `--set model=gpt-6-luna` or Cloudflare's `--set account=<id>`; `--no-key` removes the stored key of a service that works without one. Reads `HORTUS_PROVIDER_KEY` if it is set. |
| `hortus cred import-storage-state <file> --user <u> --domains <list> (--name <n> \| --credential <id>)` | Import a Playwright `storageState` JSON as a user's personal browser sign-in. Only data for the listed domains is kept.      |
| `hortus ssh fingerprint`                                                    | Print the SSH server's host key fingerprint, so you can tell people what their SSH client should show on first connect.   |
| `hortus web status`                                                         | List workspaces that host web apps and the state of their web sandboxes.                                                   |
| `hortus web start\|stop\|reboot <workspace_id>`                              | Start, stop or restart a workspace's web sandbox. `reboot` starts a stopped sandbox.                                        |
| `hortus service status` | List workspaces that have container services and the state of their service sandboxes. |
| `hortus service list <workspace_id>` | List a workspace's services with their images, addresses and state. |
| `hortus service start\|stop\|reboot <workspace_id>` | Start, stop or restart a workspace's service sandbox. `reboot` starts a stopped sandbox. |
| `hortus service restart <workspace_id> <service>` | Restart one service, given by name or ID. |
| `hortus service pull <workspace_id> <service>` | Download the newest version of a service's image, then switch to it. |
| `hortus service logs <workspace_id> <service> [--lines 100]` | Print a service's latest output. |
| `hortus service prune-images <workspace_id>` | Remove images no service uses. Volumes are never touched. |
| `hortus service disk-reset <workspace_id> [--force]` | Erase the disk that holds a workspace's volumes and images, while its service sandbox is stopped. `--force` also deletes every volume and turns off every service, but only if the disk is damaged or container services are turned off on the server. |
| `hortus volume list <workspace_id>` | List a workspace's volumes and the services that use them. |
| `hortus volume delete <workspace_id> <volume> --confirm` | Delete a volume no service uses, with everything in it. |
| `hortus oci-cache status` / `hortus oci-cache purge` | Show how much the cache of public container images holds, or empty it. |
| `hortus check status` | List running check sandboxes and the checks running in them. |
| `hortus check stop\|restart <workspace_id>` | Stop a workspace's check sandbox (checks running in it are skipped) or replace it with a fresh one. |
| `hortus schedule list <workspace_id>` | List a workspace's schedules with the result of their latest check. |
| `hortus schedule check <schedule_id> [--live]` | Run a schedule's check once and print the result. Without `--live` it is a test that changes nothing; with it the result is recorded and acted on like a scheduled check. |
| `hortus context inspect <workspace_id> [--cwd <dir>] [--diagnostics]` | Show the AGENTS.md files and skills a new session in the workspace would load, optionally for a working folder. `--diagnostics` also lists skipped files and why. Personal skills and instructions are not included. |
| `hortus skills list <workspace_id> [--cwd <dir>]` | List the skills in a workspace's files with the `/name` people type to use them. |
| `hortus session subagents <session_id>` | List the subagents a session's agent started, with how each one ended. |
| `hortus session subagent-cancel <session_id> [<run_id> \| --all]` | Stop one or all of a session's subagents that work in the background. The agent learns about it with the next message. |
| `hortus relay login` | Enroll this server with a relay by approving it in a browser. Options for a relay: `--endpoint <host[:port]>` (otherwise you are asked), `--ca <file>` and `--spki-pin <sha256>` for one with a private certificate authority or a fixed key, `--name <name>` for the name you would like, and `--replace` to give up an earlier enrollment whose relay is gone. |
| `hortus relay enroll [--token [token]] [--instance-id <id>]` | Enroll with a token from the relay's operator, or, without `--token`, through the configuration of a relay you run. Takes the same options. Run it again when a new certificate authority's terms have to be accepted. |
| `hortus relay status` | Show the relay, the connection to it, this server's addresses, and their certificates or why one is missing. |
| `hortus relay on\|off` | Use the relay, or stop using it and have it delete this server's addresses and custom domains. |
| `hortus relay caa` | Print DNS records that limit who can get certificates for this server's names. |
| `hortus relay ssh <host> [--port 443] [--ca <file>]` | Connect standard input and output to the SSH server behind a relay, as a `ProxyCommand` for SSH clients. It runs on the computer people connect from and needs no `hortusd` there. |
| `hortus image build`                                                        | Rebuild the VM image. New VMs use it immediately, and running VMs keep the image they started with.                         |
| `hortus pause` / `hortus resume`                                            | Emergency stop for all LLM spending. Running turns halt at their next step, and nothing new starts until you resume.        |

If stdin is not a TTY, the CLI reads its answers from stdin one line at a time, so you can script it:

```sh
printf 'admin\ncorrect-horse-battery\n' | hortus init
HORTUS_PROVIDER_KEY=sk-... hortus provider set openai
```

Most other administration, such as users, groups, workspaces, network settings and limits, is done in the Console's Admin panel.

## Configuration

Settings live in `~/.hortus/hortusd.json`. The file is created with every default filled in, and it is validated at startup: an invalid entry stops `hortusd` with a message that names the entry. The main settings are:

| Section        | Key settings (defaults)                                                                                                                                                                                       |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `console`      | `listen` (`127.0.0.1:7443`), `base_url` (`http://localhost:7443`), `tls` (`{ cert, key }` or `null`), `trust_proxy` (`false`)                                                                                 |
| `model_presets`, `default_model_preset` | Named sets of models, `[{ id, name, description, system_admins_only, models }]`, and the `id` of the default one (one preset, `default`, with every role — `agent`, `subagent_fast`, `classifier_stage1`, `classifier_stage2`, `pi_detector` — unconfigured at first; `subagent_fast`, the model of read-only Explore subagents, is optional and falls back to `agent`). Each configured role stores `provider`, `model` and `usd_per_mtok: { input, output }` (optional `cache_read` and `cache_write`, defaulting to 10% and 125% of `input`). When picking a model in the Console, models are fetched from the provider's `/models` API and missing prices or context windows are auto-filled from `models.dev` (editable before saving). A workspace uses the default unless a preset is chosen in its AI models settings; `system_admins_only` presets can be chosen only by System Admins. An older file with a single `models` block is read as one preset named Default. Presets are managed under Settings → Admin → AI & models. |
| `search`       | `max_results` (`10`, at most 20). The services themselves are added under Settings → Admin → AI & models or with `hortus provider set search:<service>`.                                                     |
| `ssh`          | `listen` (`127.0.0.1:2222`, `null` turns SSH off), `public_host` (host and optional port shown in the Console, default: the Console's host and the listen port), `proxy_protocol` (`false`; only with a loopback `listen`), `keepalive_interval_s` (`30`), `keepalive_count_max` (`3`) |
| `vm`           | `cpus` (`2`), `mem_mb` (`4096`), `scratch_mb` (`16384`), `max_concurrent` (`8`), `max_login` (`2`), `max_inspect` (`2`), `max_shell` (`4`), `max_web` (`4`), `web_cpus` (`2`), `web_mem_mb` (`2048`), `web_scratch_mb` (`4096`), `max_check` (`8`), `check_cpus` (`1`), `check_mem_mb` (`1024`), `check_scratch_mb` (`4096`), `check_idle_timeout_min` (`10`), `check_max_lifetime_hours` (`24`), `max_service` (`4`), `service_cpus` (`2`), `service_mem_mb` (`2048`), `service_scratch_mb` (`8192`), `service_disk_mb` (`16384`, the least size of a services disk; it is never smaller than the workspace's quota and takes up only what is stored on it), `idle_timeout_min` (`15`), `shell_idle_timeout_min` (`10`), `boot_timeout_s` (`60`), `image_dir` (`~/.hortus/images/current`) |
| `web`          | `base_domain` (`null` turns web hosting off), `max_sites_per_workspace` (`5`), `max_conns_per_site` (`128`), `max_request_body_mb` (`25`), `request_timeout_s` (`60`), `stream_idle_timeout_s` (`300`), `public_rate_limit_rpm` (`600`), `public_max_conns_per_ip` (`48`), `public_max_stream_min` (`60`) |
| `services`     | `enabled` (`true`), `max_services_per_workspace` (`8`), `max_volumes_per_workspace` (`16`), `pull_timeout_s` (`300`), `allowed_registries` (`null` allows every registry the sandbox can reach; a list such as `["docker.io", "ghcr.io"]` allows only those) |
| `containers`   | `execution_podman_enabled` (`true`: `docker` and `podman` in Execution and SSH sandboxes), `registry_cache_enabled` (`true`), `registry_cache_max_mb` (`4096`), `max_blob_mb` (`2048`, larger image layers are passed on without being stored), `registry_mirrors` (`[{ prefix, location, insecure }]`, tried before the registry itself) |
| `relay`        | `enabled` (`false`), `endpoint` (the relay's host name, with `:port` unless it is 443), `ssh_enabled` (`true`), `l7_public_edge` (`true`: the relay serves public web apps itself), `acme.directory_url` (Let's Encrypt; another authority works only if it needs no account set up in advance, called external account binding), `acme.prefer_dns01_wildcard` (`true`: one certificate for all web apps), `ca_bundle` and `acme.ca_bundle` (PEM files for a relay or certificate authority that the system doesn't trust), `spki_pin` (SHA-256 of the relay's key), `allow_private_endpoint` (`false`; only for a relay in a private network). Enrolling and Settings → Admin → Relay set most of these. |
| `workspaces`   | `root_dir` (`~/.hortus/workspaces`), `default_quota_mb` (`10240`), `min_free_disk_mb` (`4096`), `max_upload_mb` (`50`)                                                                                         |
| `network`      | `dns_resolvers` (`1.1.1.1`, `8.8.8.8`), `internal_dns_zones`, `egress_deny_cidrs`, `egress_allow_cidrs`. Write addresses and ranges in full, such as `10.0.0.0/8`.                                              |
| `integrations` | `sync_interval_s` (`300`), `poll_interval_s` (`15`), `backfill_days` (`30`)                                                                                                                                    |
| `schedules`    | `tick_s` (`20`): how often due schedules are started and the daily limits roll over |
| `instructions` | AGENTS.md and skills: `max_read_kb` (`256`, larger files are skipped), `max_file_kb` (`32`, one AGENTS.md shown to the agent), `max_total_kb` (`64`, all AGENTS.md text per phase), `skill_max_count` (`50`) and `skill_catalog_kb` (`16`) for the skill list the agent sees, `skill_body_kb` (`32`), `max_depth1_dirs` (`200`), `max_entries_per_skill_dir` (`200`), `max_personal_skills_per_user` (`100`) |
| `subagents`    | `enabled` (`true`), `max_concurrent_per_session` (`4`), `default_max_turns` (`15`), `max_turns_per_run` (`30`, the most one task may ask for), `max_total_turns_per_run` (`60`, across follow-up tasks), `max_background_runtime_min` (`30`) |
| `limits`       | `global_daily_usd` (`100`), `default_workspace_daily_usd` (`100`), `default_session_usd` (`25`), `default_plan_timeout_min` (`60`), `default_execution_timeout_min` (`120`), `min_schedule_interval_min` (`5`, schedules that always start the agent), `min_check_interval_min` (`1`, schedules with a check), `inactive_session_close_days`, `max_personal_workspaces_per_user` |

Paths may start with `~/.hortus/`, which is resolved against `HORTUS_HOME`, or with `~/`. The full schema is in [`src/daemon/config.ts`](src/daemon/config.ts).

**SSH beyond localhost:** set `ssh.listen` to an address other machines can reach, such as `0.0.0.0:2222`, or keep it on loopback behind a TCP proxy that sends PROXY headers and set `proxy_protocol: true`. Set `ssh.public_host` when people connect through a different name or port than the Console's. `hortusd` warns at startup when SSH listens only on loopback while the Console is served to other machines.

**Web apps:** set `web.base_domain` to a domain whose subdomains all point at this server, such as `apps.example.net` with a wildcard DNS record `*.apps.example.net`. Each app is served at `<name>.apps.example.net` on the same port and scheme as the Console, so a TLS certificate or reverse proxy must also cover `*.apps.example.net`. The Console must not live under that domain (use a sibling such as `hortus.example.net`). With `base_domain` set, requests whose `Host` is neither the Console nor an app get `421`. Sandboxes, the agent's web tools, webhooks, scheduled web address checks and remote connectors can't reach `base_domain` or any name under it, even sites you host elsewhere. That matters most when you give web apps a whole domain such as `mybrand.com`: if you need other names under it, use a subdomain such as `apps.mybrand.com`.

**Container services:** images from Docker Hub, `ghcr.io`, `quay.io`, `gcr.io`, `registry.k8s.io` and `mcr.microsoft.com` that need no sign-in go through a cache on the host, which every sandbox shares. Images that need a sign-in (an API key credential with `REGISTRY_USERNAME` and `REGISTRY_PASSWORD`) are downloaded by the service sandbox itself and never cached. Services reach the public internet only; a System Admin can let the services of one workspace reach the internal networks that workspace is allowed, for example for a company registry. hortus doesn't back up volumes.

**Serving beyond localhost:** set `console.listen` and `console.base_url` to the public address. Then either give `console.tls` a certificate and key, or put a reverse proxy in front and set `trust_proxy: true`. Web apps then also get the proxy's own `X-Forwarded-…` headers, such as `X-Forwarded-User`, so let the proxy remove the ones that visitors send. `base_url` must match the address users' browsers use: the CSRF check compares `Origin`/`Host` against it, and passkeys are bound to its host name. Passkeys don't work when `base_url` is an IP address.

**Behind NAT or without a public address:** use a relay, as described [below](#reach-hortus-through-a-relay).

### Environment variables

| Variable                | Effect                                                                  |
| ----------------------- | ----------------------------------------------------------------------- |
| `HORTUS_HOME`           | Data directory (default `~/.hortus`). Use a separate one for development. |
| `HORTUS_PROVIDER_KEY`   | API key for `hortus provider set`, so it isn't prompted for             |
| `HTTPS_PROXY`, `NO_PROXY` | Proxy for the connections to the relay and the certificate authority, also for `hortus relay` commands |
| `HORTUS_CONTAINER_TOOL` | Container tool for `hortus image build` (default: docker, then podman)  |
| `HORTUS_MODEL_CATALOG_URL` | Override the model pricing/context catalog URL (default `https://models.dev/api.json`; set empty to disable external catalog lookups) |
| `HORTUS_TEST_IMAGE`     | VM image directory used by the VM tests                                 |

### Data directory

```
~/.hortus/
├── hortusd.json      configuration
├── db.sqlite         database: upgraded when hortusd starts, after which an older hortus can't open it, so back it up before upgrading
├── master.key        encryption key for stored secrets: back it up, without it they can't be read
├── PAUSED            present while `hortus pause` is in effect
├── images/current    symlink to the active VM image build
├── workspaces/       workspace folders; .shell_homes/<workspace>/<user> holds SSH home folders,
│                     .service_disks/<workspace> the volumes and images of container services
├── oci_cache/        cache of public container images; can be emptied at any time
├── data_source_blobs/, session_blobs/
└── run/              CLI socket and per-VM runtime files
```

Only one `hortusd` can use a home directory at a time.

## Reach hortus through a relay

A relay is a server on the internet that passes visitors on to `hortusd`. `hortusd` connects out to it on port 443, so it can stay on `127.0.0.1` behind NAT or a firewall, with no open port and no certificate of your own to look after. People can then open the Console and web apps from anywhere, and connect over SSH. You need the address of a `hortus-relay`, run by you or by someone else.

### Set it up

1. Start `hortusd` and create the first System Admin, as in the [Quick start](#quick-start).
2. On the server, run the command that fits the relay:

   ```sh
   hortus relay login             # you can sign in to the relay in a browser
   hortus relay enroll --token    # the relay's operator gave you a token
   hortus relay enroll            # you run the relay: see below
   ```

   It asks for the relay's address and shows the names the relay gives this server, such as `demo.hortus.example` for the Console and `*.demo.apps.example` for web apps. Before it changes `console.base_url` and `web.base_domain` in `hortusd.json` to them, it asks. It also asks you to accept the terms of the certificate authority, Let's Encrypt unless you set another one.

3. Restart `hortusd`. `hortus relay status` shows when it is connected and has its certificates.
4. Open the Console at its new address, sign in with your password and add your passkeys again: passkeys belong to the old address. Signing in at `http://localhost:7443` no longer works, but the `hortus` command does.

**A relay you run** gives out no names. First set `console.base_url` to `https://` and a name of yours, such as `https://hortus.example.net`, and `web.base_domain` to a second one that isn't under it, such as `apps.example.net`. Point `hortus.example.net` and `*.apps.example.net` at the relay in DNS. Then run `hortus relay enroll`. It prints the server's public key and names for the relay's configuration, and the command that finishes the enrollment once they are there.

Settings → Admin → Relay shows the same state as `hortus relay status`, how much of the relay's limits is used, every app that is reachable through it, and the certificates and DNS records. It also has the switches for SSH and public web apps. If the relay can't be reached or a certificate is missing, it says why, and a System Admin who has fixed the cause can have hortus try again at once. System Admins get a notification about problems that don't pass by themselves, and when there has been no connection for an hour.

To stop, run `hortus relay off`. The relay then deletes this server's addresses. `console.base_url` and `web.base_domain` in `hortusd.json` still have the names from the relay, where nobody can open the Console and web apps any more. Set both back before you restart `hortusd`, `web.base_domain` to `null` if you had no web apps before. The command says what they were. After a restart hortus no longer knows that: then set them to addresses of your own and restart again.

### Web apps and custom domains

Web apps are at `https://<name>.<web.base_domain>`, and private ones ask people to sign in as before. A public app can also have a domain of your own. Choose "Custom domain" next to the app and add the DNS records it shows: a TXT record that proves the domain is yours, and a record that points it at the relay. The Console shows what is still missing. If the domain's DNS is on Cloudflare, "Set up with Cloudflare" adds the records for you with an API token that is used once and never stored. The relay gets the certificate, and can redirect `www` to the domain.

One public app can also use `web.base_domain` itself: with `mybrand.com`, a blog can be at `mybrand.com` while the other apps stay at `<name>.mybrand.com`. The Console and the relay then need names outside `mybrand.com`. The wildcard record `*.mybrand.com` doesn't cover `mybrand.com`, so add the records that the Console shows. Don't use a CNAME record there, because the certificate authority would then apply the CAA records of its target to the other apps' certificates too. If your apps rely on a wildcard further up, such as `*.example.net` for `apps.example.net`, first add `*.apps.example.net`: the new records stop the one further up from working for them. `www.mybrand.com` is an app address and can't redirect. To use both names for one app, change its address to `www`.

### SSH

The SSH & SFTP page shows the commands for each workspace, and an entry for `~/.ssh/config` like this one:

```
Host storefront
  HostName demo.hortus.example
  User <workspace ID>
  ProxyCommand hortus relay ssh %h
```

For this, people need the `hortus` command on their own computer: a checkout of this repository with `pnpm install` and `pnpm link --global`, but no `hortusd`. The page also shows an alternative that needs only OpenSSL. Set `ssh.public_host` if the SSH port can be reached directly too; the page then lets people choose between both ways.

### What the relay's operator can read

- **Not the Console, private web apps and SSH.** They are encrypted all the way between the visitor and your server, which alone has the keys. The operator sees which name someone opens, from where, when, and how much data flows.
- **Everything that visitors and public web apps send each other,** custom domains included, because the relay serves these itself to cache pages and offer HTTP/2. To prevent that, turn off "Public edge caching & custom domains". Public apps are then encrypted up to your server too, and custom domains stop working.

A dishonest operator could still try to get certificates for your names from a certificate authority and intercept visitors. For names whose DNS you manage, `hortus relay caa` prints records that forbid it. Public certificate logs show every certificate that was issued, and so the names of the Console, public apps and custom domains. The names of private apps are in there too if you turn off "Wildcard HTTPS for private apps" or if the relay doesn't offer it.

## Development

```sh
export HORTUS_HOME=$PWD/.tmp/dev    # never develop against your real ~/.hortus
pnpm dev                            # daemon, restarts on change
pnpm dev:web                        # Vite dev server on :5173, proxies /api to :7443
```

With the Vite dev server, set `console.base_url` to `http://localhost:5173` in the dev `hortusd.json`. Otherwise the CSRF check rejects requests.

| Script           | What it runs                                                                                         |
| ---------------- | ---------------------------------------------------------------------------------------------------- |
| `pnpm test`      | Vitest suite in `test/`. Tests that boot real VMs run only when `/dev/kvm` is usable and an image exists at `HORTUS_TEST_IMAGE` (default `.tmp/vmhome/images/current`). |
| `pnpm eval`      | Behavioral LLM test harness in `eval/`: runs target and regression scenarios through the real engine across any number of `--model` or `--config` providers (`pnpm eval --help`, `--print-config-example`). Prompt length, consistency, contradiction audits and baseline comparisons live in `.agents/skills/verify-prompts/SKILL.md`. |
| `pnpm typecheck` | `tsc` for the server and the Console                                                                 |
| `pnpm lint`      | ESLint                                                                                               |
| `pnpm format`    | Prettier over the server, tests and Console (`pnpm format:check` only checks)                        |
| `pnpm --dir web e2e` | Console end-to-end scripts in `web/e2e/`, run in parallel. They need Playwright's headless Chromium (`pnpm --dir web exec playwright-core install --no-remove chromium-headless-shell`) or `CHROMIUM_PATH`. |

### Layout

```
src/
├── daemon/          hortusd
│   ├── containers/  cache of public container images, registry settings for sandboxes
│   ├── core/        users, auth, ACLs, workspaces, files, uploads, integrations, usage…
│   ├── engine/      agent loop, tools, safety classifier & gates, approvals, schedules, MCP connectors
│   ├── http/        Hono app (REST + SSE), VNC proxy
│   ├── llm/         provider layer (Anthropic, OpenAI Responses, OpenAI Chat Completions)
│   ├── net/         user-space TCP/IP stack, DNS proxy, egress firewall
│   ├── services/    container services: service sandboxes, volumes, connections between sandboxes
│   ├── relay/       connection to a relay, visitors that come through it, certificates, custom domains
│   ├── ssh/         SSH server, SSH keys, SSH sandboxes and the channel protocol to them
│   ├── vm/          QEMU microVM lifecycle, image build, guest channel
│   ├── web/         web app hosting: web sandboxes, app settings, sign-in for private apps, reverse proxy
│   └── db/          schema.sql, migrations and data access
├── exec/            hortus-exec (guest agent)
├── cli/             hortus admin CLI
└── shared/          types and wording shared by the daemon, guest and Console
web/                 Console (React, Vite, Tailwind, shadcn)
image/               Dockerfile and init scripts for the guest image
test/                Vitest tests
eval/                Behavioral LLM evaluation harness (target & regression scenarios)
```

## Known limits

- Only x86_64 hosts have been exercised.
- The guest network is IPv4 only.
- The connection to a relay uses WebSocket, not QUIC. Over a slow uplink, a large download can hold up other visitors for a moment; a smaller `net.ipv4.tcp_notsent_lowat`, such as `sysctl net.ipv4.tcp_notsent_lowat=131072`, shortens that.

[DECISIONS.md](DECISIONS.md) lists more ("Review status & known limits").
