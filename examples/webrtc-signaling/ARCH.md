# webrtc-signaling architecture

## Why it forwards instead of running the reference server

The deployment runs apps next to the backplane, and the backplane already keeps signaling rooms per app and tenant (`src/webrtc/`), which pass defuss-webrtc's conformance suite. A copy of the reference server would hold a second room store with its own memory, limits and fixes to keep in step. This process holds nothing: one defuss-serve plugin owns the whole origin, answers `/readyz` itself, and hands every other path to the backplane client's `webrtc.proxy`, mounted at `/` so that paths match the reference server's. Why one plugin: defuss-serve refuses an exact route inside another plugin's prefix, and the first version, with a separate readiness plugin, did not start ("Plugin route collision").

The build bundles `src/main.ts` with every dependency into `dist/server.js`, because the deployment ships `dist/` and installs nothing. It imports the backplane client from this repository's `src/`, so the server and the daemon it talks to come from the same checkout.

## Security

The proxy replaces the app's key and the server password field on every request (`X-Backplane-Key`, `X-Backplane-Server-Password`), so a browser cannot send its own. Without `SERVER_PASSWORD` the server is open, as the reference server is by default: anyone who reaches it can create rooms in its tenant. Rooms are not bounded per tenant (see the backplane's ARCH), so a public open server can be filled; set `SERVER_PASSWORD` when that matters. The listener binds 127.0.0.1 only and answers for loopback and the configured hostnames.

## Privacy

Offers and answers carry ICE candidates, which include the peers' IP addresses. They live in the backplane's memory for at most 120 seconds and are never written to disk or to a log.

## Operations

`/readyz` reports whether the backplane answers. A restart of the backplane empties the rooms; peers find themselves gone and rejoin, as with the reference server.
