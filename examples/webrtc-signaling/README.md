# webrtc-signaling

A WebRTC signaling server that answers like [defuss-webrtc](https://github.com/kyr0/defuss-webrtc)'s reference server (`server/`, room protocol v1). Clients written for that server only need this server's URL as their room server base. It keeps no state: the rooms live in [defuss-backplane](../../README.md#webrtc-signaling), in one tenant of the app `webrtc-signaling`, and this process forwards each request there with the app's bot key.

VERIFIED: defuss-webrtc's own conformance suite (`defuss-webrtc/conformance`, 0.2.0) passes against the bundled `dist/server.js`, open and with a server password (`tests/server.test.ts`, run by the repository's gate).

## Run it

```sh
bun install
bun run build          # dist/server.js, one file with every dependency inside
PORT=8787 BACKPLANE_PORT=43127 BACKPLANE_API_KEY=<bot key for app webrtc-signaling> bun dist/server.js
```

A bot key comes from the backplane's root key: `connectBackplane({ app: "webrtc-signaling" }).bots.create({ name: "webrtc-signaling", apps: ["webrtc-signaling"] })`.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8787` | Port on 127.0.0.1, as the reference server's. |
| `BACKPLANE_PORT` | `43127` | The backplane daemon's port on 127.0.0.1. |
| `BACKPLANE_API_KEY` | required | A bot key for the app `webrtc-signaling`. |
| `SIGNALING_TENANT` | `default` | The backplane tenant that holds the rooms. |
| `SERVER_PASSWORD` | empty | As in the reference server: when set, every `/v1` request must send it in `X-Server-Password`. |
| `PUBLIC_ORIGINS` | empty | Comma-separated origins whose hostnames the listener answers for besides loopback. |
| `TRUST_LOOPBACK_PROXY` | `0` | `1` behind a proxy on 127.0.0.1 that overwrites the forwarding fields. |

The service checks every setting at startup and reports all problems in one line. It logs one line per event with an ISO-8601 UTC timestamp, and stops cleanly on `SIGTERM`.

## Routes

`/v1/*` is room protocol v1, with the reference server's statuses, error codes, messages and CORS. `/readyz` answers 200 while the backplane answers, and 503 otherwise; it is the one path the reference server lacks, for the deployment's checks.

## Deploy

With the [Hetzner deployment](../../infra/DOMAINS.md), add the app to `.deployment/apps.yml` and build it before `make deploy`, which ships `dist/` as it is:

```yaml
  - name: webrtc-signaling
    port: 43190
    domains:
      - webrtc-signaling.example.org
    artifact: examples/webrtc-signaling
```

```sh
(cd examples/webrtc-signaling && bun install && bun run build) && make deploy
```
