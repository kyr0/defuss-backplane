"""Project-local verifier policy. Agents MAY extend it; every gate executes it fail-closed."""

CONFIG = {
    "coverage_min": 60,
    "lint_command": None,          # None → `make lint` (uv run ruff check . | bunx oxlint --deny-warnings).
    "test_command": None,          # None → `make test`. Commands run in the repo root.
    "coverage_command": None,      # None → `make coverage`; output needs `TOTAL <n>%` or an `All files |…|` table.
    "integration_commands": [],    # [] → `make integration` if present.
    "e2e_commands": [],            # [] → `make e2e`: build + consume the publishable artifact.
    "e2e_paths": [],               # globs e2e depends on, e.g. ["web/*"]: e2e reruns only when one (or a build file) changed; [] → any code file.
    "timeout_s": 180,
    # `init` on a GitHub remote writes .github/workflows/verify.yml (uv/bun via their official setup actions) unless a
    # workflow already runs `make verify`, these commands or every verify verb. None → make setup, make verify.
    "ci": None,                    # None | False (no CI workflow) | ["make setup", "make ci"] (one step each)
    "layout": True,                # Makefile verbs + gitignored secrets, runtime state, dist/, caches and package folders.
    "strict": True,               # docs.pages, gitignore and package block; False makes them warnings (a project created before 0.6.0 has False).
    "gitignore_exempt": [],        # required ignore lines this project may skip, e.g. ["dist/"] for a GitHub Action that commits its build.
    "toolchain": True,             # new (sub)projects start on bun (JS/TS) / uv (Python): newly added npm/yarn/pnpm/poetry/pipenv/pdm/pip lockfiles fail.
    # Static check of every changed doc page (*.md|*.mdx|*.markdown); False disables it.
    # allow: {glob: characters a page may use as house style}, e.g. {"docs/de/*.md": "\u201e\u201c"} for German quotes.
    # phrases: extra slop regexes (any language), case-insensitive, flagged as findings.
    # html: globs of HTML pages that are prose (a project site, e.g. ["docs/*.html"]), checked in their text and
    # reader-facing attributes; other HTML files (templates, reports) are code.
    # HYPOTHESIS: most projects need no allow entry; add one only for a page whose house style needs a flagged character.
    # README.md covers the root and each package with a changed CLI|API; ARCH.md each package with changed production code
    # or deployment|schema files. A page covers the folders below it up to the next package manifest; tests, examples,
    # docs, config and data need none.
    "readme": {"exclude": []},     # folder globs exempt from README.md coverage; False drops it (the root still needs one)
    "arch": {"exclude": []},       # folder globs exempt from ARCH.md coverage; False drops it
    # Changed package.json: packageManager, description, license, author; new packages also type, linter, library build.
    "package": {"manager": "bun", "type": "module", "lint": "oxlint", "library_build": "pkgroll"},  # False disables
    # Optional for edit runs (references/EDIT.md): "guidelines" (textsorte, zielgruppe, kommunikationsziel, hausstil,
    # geschuetzte_begriffe: terms a replacement must keep) and "edit" (max_part_chars, heading_depth, attempts, the
    # budgets, tool_scope, trace, max_tokens_total); unset keys keep pro-edit's defaults.
    # The pinned VAE scaffold uses its documented sequence operator in the managed agent block.
    "prose": {"allow": {"AGENTS.md": "→"}, "phrases": [], "html": []},
}

# Deterministic invariants only; no semantic guesses.
# kinds: command | file_exists | contains | regex | not_regex
# When none of these can express an invariant (it needs parsing, several files, a running program or project
# semantics), plan the check like a test: write .vae/checks/<id>.py (stdlib, exits non-zero and prints what to fix)
# and add {"id": "<id>", "kind": "command", "command": "python3 .vae/checks/<id>.py", "claim": "..."}.
# scope: "path" = one exact file; "glob" = every changed code file matching (fnmatch); "glob" + "docs": True = every
# changed doc page matching, e.g. {"id": "docs.arch.diagram", "kind": "contains", "path": "docs/ARCHITECTURE.md",
# "text": "```mermaid", "claim": "architecture page keeps its diagram"}.
RULES = [{
    "id": "tests.no-mocks",
    "kind": "not_regex",
    "glob": "*",
    # Every alternative contains an escape, so this file never matches its own pattern.
    "pattern": r"unittest\.mock|from\s+unittest\s+import\s+mock|MagicMock\(|mock\.patch|mocker\.|"
               r"jest\.(?:mock|fn|spyOn)\(|vi\.(?:mock|fn|spyOn)\(|sinon\.|gomock\.|mock\.Mock\b|Mockito\.|@Mock\s|mockk\(|"
               r"@Mock(?:ito)?Bean\b|new\s+Mock<|Mock\.Of<|Substitute\.For<|A\.Fake<|mockall:{2}|#\[automock\]",
    "claim": "tests exercise real subsystems, not mock frameworks",
}]

RULES += [
    {"id": "backplane.network", "kind": "contains", "path": "ARCH.md",
     "text": "127.0.0.1", "claim": "architecture specifies the loopback listener"},
    {"id": "backplane.install", "kind": "contains", "path": "README.md",
     "text": "npm install defuss-backplane\n", "claim": "quick start installs the published package from npm (human decision 2026-11-26)"},
    {"id": "backplane.typescript", "kind": "command",
     "command": "test -z \"$(find src tests scripts -type f \\( -name '*.js' -o -name '*.mjs' -o -name '*.cjs' -o -name '*.jsx' \\) -print)\"",
     "claim": "sources, tests and scripts stay TypeScript; the lint step type-checks all three"},
    {"id": "backplane.registry-deps", "kind": "not_regex", "path": "package.json",
     "pattern": r"\"(?:file|link|portal):",
     "claim": "dependencies resolve from the registry, so a CI checkout without sibling repos installs them"},
    {"id": "backplane.version-sync", "kind": "command",
     "command": "v=$(node -p \"require('./package.json').version\") && grep -q \"version: \\\"$v\\\"\" src/daemon/tools.ts"
                " && grep -q \"version: \\\"$v\\\"\" scripts/e2e.ts && grep -qF \"defuss-backplane-$v.tgz\" scripts/e2e.ts"
                " && grep -q \"serviceVersion: \\\"$v\\\"\" src/daemon/telemetry.ts",
     "claim": "the MCP server version, the telemetry service version and the packed-consumer tarball follow package.json"},
    # A bare `logs` line from bun's template once ignored admin/logs/, so CI's checkout lacked a console module the
    # local tree had (VERIFIED 2026-12-03, run 47091371343).
    {"id": "backplane.no-ignored-sources", "kind": "command",
     "command": "test -z \"$(git ls-files --others --ignored --exclude-standard -- admin src scripts tests examples/linear-clone/src examples/linear-clone/tests examples/linear-clone/scripts | grep -v node_modules)\"",
     "claim": "no source, test or script file is hidden by .gitignore, so a clean checkout builds what the local tree does"},
    # The repository has one gate, so the example's own verbs run here, its browser e2e included.
    {"id": "linear-clone.verify", "kind": "command", "timeout_s": 1200,
     "command": "make -C examples/linear-clone setup verify",
     "claim": "the linear-clone example installs from the packed backplane, lints, passes its tests, its coverage floor"
              " and its journey in Chromium, Firefox and WebKit against the built app"},
    # A frozen install keeps the backplane dependencies the example's lock recorded, even after the root changed them.
    {"id": "linear-clone.backplane-lock", "kind": "command",
     "command": "python3 .vae/checks/linear_clone_lock.py",
     "claim": "the example's bun.lock records the root package.json dependencies for its packed backplane"},
    # The deployed signaling server must keep answering like defuss-webrtc's reference server (human requirement
    # 2026-12-03); that server's own conformance suite is the check, against the bundle the deployment ships.
    {"id": "webrtc-signaling.conformance", "kind": "command", "timeout_s": 600,
     "command": "cd examples/webrtc-signaling && bun install --frozen-lockfile && bun run lint && bun run build && bun test ./tests",
     "claim": "examples/webrtc-signaling's dist/server.js passes defuss-webrtc's conformance suite, open and with a server password"},
    # infra/bundle.py builds the release from a copy of this checkout: a build step that needs a file the copy lacks
    # fails only here (VERIFIED 2026-12-03: scripts/build-admin.ts and admin/ were missing after the port).
    {"id": "infra.deploy-check", "kind": "command", "timeout_s": 900,
     "command": "make deploy-check",
     "claim": "infra/ passes its domain tests and playbook syntax checks, and the Linux release and the linear-clone bundle build from this checkout"},
    # The frontend renders JSX through defuss-morph and changes the shell through defuss-query (human requirement).
    {"id": "linear-clone.morph-rendering", "kind": "not_regex", "glob": "examples/linear-clone/src/web/*.ts*",
     "pattern": r"\.(?:innerHTML|outerHTML)\b|insertAdjacent(?:HTML|Element|Text)|\.replaceChildren\(|"
                r"\bdocument\.createElement(?:NS)?\(|\.textContent\s*=|\.appendChild\(|\.(?:set|remove)Attribute\(",
     "claim": "the frontend renders through defuss-morph and changes the DOM through defuss-query, not by hand"},
]
