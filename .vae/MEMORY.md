# Agent memory

<!-- One tagged line per durable fact NOT derivable from code, git or docs:
- VERIFIED[scope] fact BC evidence
- HYPOTHESIS[scope] claim BC observation; falsifier=`cmd`
- UNKNOWN[scope] gap BC missing evidence
[scope] = the narrowest path|module|command|condition the evidence covers, not a topic: the entry decides nothing
outside it, and recurrence inside one subsystem never widens it.
Every line carries its BC and stays within 240 chars. Replace stale lines instead of appending.
Mechanizable lessons belong in tests or .vae/VERIFY.py.
Budget 4 KiB (`vae.py doctor --repo .`); entries are injected at session start. -->
- VERIFIED[scripts/e2e.ts npm install --prefer-offline] a just-published dependency version fails ETARGET from npm's stale cached metadata; `npm view <pkg>@<version> version` refreshes it BC defuss-rpc 4.0.0 on 2026-11-24
- VERIFIED[macOS e2e, headless WebKit] with the display off (locked screen) every WebKit click fails "<html> intercepts pointer events"; `caffeinate -du` restores it BC probe 2026-11-30
- VERIFIED[upgrade from a released data root] tests and e2e use fresh roots, so a defuss-auth option change (config fingerprint) and uncataloged 0.3.0 schedules passed the gate; probe on a copy of an old root BC 2026-12-03
- VERIFIED[gate run in the background, then the turn ends] the Stop hook starts a second gate at once; both `make e2e` runs share tmp/defuss-backplane-admin-e2e.pid, one admin daemon is orphaned and `make restart` fails with "Scheduler directory has an active authority"; run one gate at a time BC 2026-12-03
