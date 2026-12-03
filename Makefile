# Daemon lifecycle and release verification. Both runtimes use the same build.
NAME ?= defuss-backplane
RUNTIME ?= node
RUN  ?= exec $(RUNTIME) dist/cli.js
N    ?= 50
FORMAT ?= json
export RUN
# The CLI loads .env itself under both runtimes, preserving literal key characters.

.PHONY: help setup start stop restart status log metrics bench test coverage lint e2e verify logs mcp-config fixtures e2e-live env health healthz results bot admin
.DEFAULT_GOAL := help

help: ## list the verbs with their usage (default goal)
	@awk -F':.*## ' '/^[a-zA-Z0-9_ -]+:.*## /{printf "  %-12s %s\n", $$1, $$2}' $(firstword $(MAKEFILE_LIST))

# Under CI (GitHub Actions sets CI=true) setup also installs the browsers' system libraries, through sudo: an Ubuntu
# runner lacks some that Firefox and WebKit need (VERIFIED: run 47099789046). A developer's machine keeps its own.
setup: ## install locked development dependencies (mise supplies pinned runtimes), Chromium, Firefox, WebKit and a missing .env
	@if command -v mise >/dev/null 2>&1; then mise install; fi
	bun install --frozen-lockfile
	./node_modules/.bin/playwright-core install $(if $(CI),--with-deps) chromium firefox webkit
	@$(MAKE) -s env

build: ## build the ESM package, types and executable
	bun run build

# The lifecycle verbs print JSON (FORMAT=text: one line each) from scripts/service.ts.
SERVICE = node scripts/service.ts --name $(NAME) --lines $(N) --format $(FORMAT)
start: ## build quietly, then run RUN detached (pid in tmp/, logs appended to var/log/); prints its state as JSON
	@$(SERVICE) --run "$$RUN" --build "bun run build" start

# setup creates a missing .env from .env.example with a random bot key, readable by the owner only. Why random, not a
# fixed default key: every holder may access every tenant. An existing .env is never rewritten.
env: ## create a missing .env with a random API_KEY and auth master key, readable by you only; an existing .env only gains a missing master key
	@if [ -f .env ]; then node scripts/master-key.ts .env; else $(MAKE) -s .env; fi

.env:
	@(umask 077; set -C; sed -e "s/^API_KEY=$$/API_KEY=$$(openssl rand -hex 32)/" \
	  -e "s/^BACKPLANE_AUTH_MASTER_KEY=$$/BACKPLANE_AUTH_MASTER_KEY=$$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')/" \
	  .env.example > $@) && echo "created .env with a new API_KEY and BACKPLANE_AUTH_MASTER_KEY"

stop: ## SIGTERM the service group, SIGKILL after 5 s; prints JSON
	@$(SERVICE) stop

restart: stop start ## stop, then start

status: ## running | dead | stopped as JSON; exits 1 only when dead (a stale pid)
	@$(SERVICE) status

log: ## the last N=50 stdout and stderr entries merged by time, one JSON object per line
	@$(SERVICE) log

logs: log

# The MCP client entry (`.mcp.json` format) for this daemon, URL and bot key read from MCP_ENV; scripts/e2e.ts writes
# its own with MCP_ENV and MCP_OUT pointing at the throwaway daemon, so the e2e connects exactly as a client would.
MCP_ENV ?= .env
MCP_OUT ?= .mcp.json
mcp-config: ## write this daemon's MCP client entry (URL, bot key header) into .mcp.json, mode 600, other servers kept
	@node scripts/mcp-config.ts --name $(NAME) --env $(MCP_ENV) --url 'http://127.0.0.1:$${PORT:-43127}/mcp' \
	  --header 'Authorization: Bearer $${API_KEY}' $(foreach f,$(MCP_OUT),--out $(f))

# The deep suite's video, committed. Playwright's Chromium has no H.264, so it is VP9 with a keyframe every second.
# The noise holds the bitrate at 1.5 Mbit/s: a seek opens a new range only megabytes ahead of what has arrived.
fixtures: ## regenerate input/video.webm (20 s, 640x360, VP9, about 4 MB) with ffmpeg
	ffmpeg -hide_banner -loglevel error -y -f lavfi -i "testsrc2=duration=20:size=640x360:rate=25,noise=alls=30:allf=t+u" \
	  -c:v libvpx-vp9 -b:v 1500k -minrate 1500k -maxrate 1500k -g 25 -deadline realtime -cpu-used 8 -an input/video.webm

health: ## readiness of the running daemon (/readyz) as JSON; exits 1 unless it passes
	@$(SERVICE) --path /readyz probe

healthz: ## liveness of the running daemon (/livez) as JSON; exits 1 unless it answers
	@$(SERVICE) --path /livez probe

metrics: ## the running daemon's Prometheus scrape, with the bot key from .env; APP=<name> keeps that app's lines
	@$(SERVICE) --key-env API_KEY $(if $(APP),--app $(APP)) metrics

bot: ## create the bot user of APP=<name> on the running daemon with the root key from .env; prints its key once as JSON
	@$(SERVICE) --key-env API_KEY --app "$(APP)" bot

admin: ## give EMAIL=<email> a sign-in to /admin, password on stdin; APPS=a,b limits a new admin to those apps; a known email gets the new password
	@$(SERVICE) --key-env API_KEY --email "$(EMAIL)" --apps "$(APPS)" admin

results: ## show the last package verification results
	@cat output/e2e.json

bench: build ## time the isolated cross-runtime acceptance workload
	@time $(MAKE) e2e

# `./tests` is a path; a bare `tests` is a name filter that also matches examples/linear-clone/tests (VERIFIED).
test: ## run storage, protocol and resource tests
	bun test ./tests

coverage: ## measure source line and function coverage
	bun test --coverage ./tests

lint: ## run oxlint and the strict TypeScript checker
	bun run lint

pack: build ## pack an installable release into output/
	@mkdir -p output
	bun pm pack --destination output

e2e: pack ## install and exercise the tarball under Node.js and Bun, then admin/Makefile's verbs in Chromium
	node scripts/e2e.ts
	node scripts/e2e-admin-start.ts

# The deep suite against the daemon `make start` runs, through the client config `make mcp-config` wrote. It writes
# only to the tenant _e2e_test_backplane of the app deep-e2e, in buckets named after the run.
e2e-live: ## run the deep RPC and MCP suite against the running daemon (needs make start and make mcp-config)
	@test -f .mcp.json || { echo '{"error":"no .mcp.json; run make mcp-config"}'; exit 1; }
	node --env-file=.env scripts/deep/run.ts --mcp .mcp.json $$(test -f tmp/$(NAME).pid && echo --pid $$(cat tmp/$(NAME).pid)) --report output/deep-live.json

verify: lint test coverage e2e ## run all verification checks

gate: ## run the pinned VAE verify, review and documentation gate
	@mkdir -p tmp/vae-runner
	@tar xzf vendor/defuss-vae-dc0f6b5.tar.gz -C tmp/vae-runner
	@python3 tmp/vae-runner/plugin/scripts/vae.py gate --repo . --session backplane

.PHONY: build pack gate

# The Hetzner deployment (infra/README.md). mise's pinned Bun goes first on PATH, because infra/bundle.py ships exactly
# the version mise.toml pins and refuses any other. Why not `mise exec`: with mise's shims directory anywhere on PATH,
# as the gate appends it, mise 2026.10 leaves the PATH order alone and Homebrew's Bun wins (VERIFIED 2026-12-03).
PINNED_BUN = $(shell mise which bun 2>/dev/null)
DEPLOY = $(if $(PINNED_BUN),PATH="$(dir $(PINNED_BUN)):$$PATH" )infra/deploy
.PHONY: deploy deploy-rollback deploy-rotate-key deploy-tunnel deploy-backup
deploy: ## provision one Hetzner host and release the current checkout
	@$(DEPLOY) deploy

deploy-rollback: ## switch to the previous code slot, keeping production data
	@$(DEPLOY) rollback

deploy-rotate-key: ## replace the operator SSH key after proving the new key works
	@$(DEPLOY) rotate-key

deploy-tunnel: ## forward localhost:43127 to the daemon for the typed client
	@$(DEPLOY) tunnel

deploy-backup: ## take a quiescent snapshot and back it up to encrypted S3 storage
	@$(DEPLOY) backup

.PHONY: deploy-check deploy-ssh
deploy-check: ## build the Linux release and validate the playbooks without cloud credentials
	@$(DEPLOY) check

deploy-ssh: ## open a pinned SSH operator shell
	@$(DEPLOY) ssh

.PHONY: deploy-acme-check
deploy-acme-check: ## test renewal of each active public hostname against ACME staging
	@$(DEPLOY) acme-check
