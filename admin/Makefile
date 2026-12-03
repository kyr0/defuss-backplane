# The admin console has no process of its own: the daemon serves the built console at <url>/admin/, and the daemon's
# build (`bun run build`, which root `make start` runs) bundles this folder into dist/public/admin. So these verbs drive
# the root daemon: `make start` here and at the root start the same process, pid file and logs, and a restart picks up
# console edits. Why not a separate dev server: the console's RPC, sign-in and origin checks live in the daemon.
# VERIFIED by scripts/e2e-admin-start.ts, which make e2e runs.
ROOT := ..
SUB  := $(MAKE) --no-print-directory -s -C $(ROOT)
# The command that opens the console URL: $BROWSER when set, else the OS opener. `make start BROWSER=` opens nothing.
BROWSER ?= $(if $(filter Darwin,$(shell uname -s)),open,xdg-open)

.PHONY: help start stop restart status log
.DEFAULT_GOAL := help

help: ## list the verbs (default goal)
	@awk -F':.*## ' '/^[a-zA-Z0-9_ -]+:.*## /{printf "  %-8s %s\n", $$1, $$2}' $(firstword $(MAKEFILE_LIST))

# A daemon that already runs is kept; the browser opens either way. A missing opener only warns, since the daemon runs.
start: ## build, run the daemon detached and open the console (<url>/admin/) in the browser
	@$(SUB) start
	@url=$$($(SUB) status FORMAT=json | node -p 'const u = JSON.parse(require("fs").readFileSync(0, "utf8")).url; u ? u + "/admin/" : ""'); \
	  if [ -z "$$url" ]; then echo "the daemon logged no URL; see make log" >&2; exit 1; fi; \
	  if [ -n "$(BROWSER)" ]; then $(BROWSER) "$$url" || echo "could not open a browser; the console is at $$url" >&2; fi

stop: ## stop the daemon that serves the console
	@$(SUB) stop

restart: stop start ## stop, rebuild and start, so console edits take effect; opens the console again

status: ## running | dead | stopped as JSON; the console is at <url>/admin/
	@$(SUB) status

log: ## the daemon's last N=50 log entries
	@$(SUB) log
