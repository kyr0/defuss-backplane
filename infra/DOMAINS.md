# Public domains on the backplane VM

Each app runs as a native Bun service on loopback. nginx serves its configured hostnames on TCP 443. Each hostname gets its own publicly trusted certificate. The backplane on TCP 43127 keeps its private certificate authority, client certificates and source CIDRs. The deployment uses IPv4.

## Deploy linear-clone

From the repository root, prepare the controller environment as described in [First deployment](README.md#first-deployment), then add the app manifest.

```sh
umask 077
mkdir -p .deployment
cp infra/apps.example.yml .deployment/apps.yml
${EDITOR:-vi} .deployment/apps.yml
${EDITOR:-vi} .deployment/env
make deploy-check
make deploy
```

Replace the example hostnames with registered names in primary zones already delegated to Hetzner Cloud DNS. Set `ACME_EMAIL` to an operator contact. Supply a separate `HETZNER_DNS_TOKEN` with read/write access to the Cloud project containing all the relevant zones. The VM retains this token for unattended challenges. Isolate those zones in a DNS-only project to limit the token's reach. Keep the infrastructure `HCLOUD_TOKEN` on the controller. An existing CAA policy must permit `letsencrypt.org`. [Hetzner Cloud DNS](https://docs.hetzner.com/networking/dns/) · [Let's Encrypt CAA](https://letsencrypt.org/docs/caa/)

```yaml
apps:
  - name: linear-clone
    port: 43180
    domains:
      - tracker.example.org
      - issues.example.net
    env:
      WORKSPACE: vector
      TIME_ZONE: Europe/Berlin
```

Each app needs a unique backplane identity of up to 48 lowercase ASCII letters, digits, underscores or hyphens, starting with a letter or digit. Give it a unique loopback port and hostname set. An apex such as `example.org` works. Use complete lowercase ASCII names or IDNA A-labels. The default `WEB_CIDRS=0.0.0.0/0` exposes HTTPS publicly. Set narrower IPv4 CIDRs to limit visitors. DNS-01 needs outbound HTTPS and authoritative DNS. TCP 80 stays closed at the cloud firewall. Public issuance publishes certificate names in Certificate Transparency logs. [DNS-01 validation](https://letsencrypt.org/docs/challenge-types/#dns-01-challenge) · [Certificate Transparency](https://letsencrypt.org/docs/ct-logs/)

On deployment the controller:

1. Builds and transfers the backplane and each app. It verifies the backplane first, starts each app and checks that its main process owns the assigned loopback port and answers `/readyz`.
2. Resolves each hostname to its most specific primary zone and creates a 300-second IPv4 A record. A matching external record is reused. A conflicting external A record, CNAME or AAAA stops publication.
3. Runs Certbot with the Hetzner Cloud DNS plugin for each name individually. The plugin places and removes the DNS-01 challenge. Certbot reuses each lineage until renewal is due.
4. Validates the nginx config, reloads it and checks each hostname over TLS against the system trust store, with the VM address pinned for this probe. Only after these checks does it open TCP 443 on the first install or adjust its source CIDRs on an update.

Open either HTTPS address to reach the same workspace. Accounts and data are shared. Sign-in hands the refresh token to the page, which keeps it in its origin's storage, so the first visit to each hostname requires sign-in. nginx verifies SNI against Host, preserves the browser Origin and overwrites incoming forwarding headers. Public TLS 1.3 prefers hybrid ML-KEM key exchange and accepts classical X25519 for compatible browsers. Let's Encrypt signs the public ECDSA P-384 certificate through its normal chain. The default private backplane profile requires hybrid key exchange and ML-DSA authentication.

### Give a person access

The sample app sends no signup email. From the app's directory, run its member command against the deployment. It asks for the password on your terminal:

```bash
cd examples/linear-clone
bun run members --remote create ada@example.org ada 'Ada'
bun run members --remote list
```

`disable`, `enable` and `reset-password` take the email ([examples/linear-clone/README.md](../examples/linear-clone/README.md#members)). The command uses the active release's workspace and its scoped bot.

Under it, `infra/deploy admin APP COMMAND...` runs any app's packaged `dist/admin.js` on the VM over the pinned SSH connection, with stdin and stdout passed through: `systemd-run --pipe` as a dynamic user, with `/etc/backplane-apps/APP.bot` as its environment. Every word is quoted for the remote shell. linear-clone's `apikey NAME [PERSON]` works this way too, as `infra/deploy admin linear-clone apikey triage`; its output contains the new agent credential.

## Add another app

Build a self-contained Linux x86_64/glibc Bun application with entry point `dist/server.js`. Put browser assets and runtime dependencies inside `dist/`. An optional `input/` directory is copied alongside it. Only the reference `linear-clone` is built from source automatically. Add another list entry and deploy. `artifact` is relative to the repository root or absolute.

```yaml
  - name: notes
    port: 43181
    artifact: ../notes
    domains:
      - notes.example.org
      - notebook.example.net
```

The manifest supplies `PORT`, `BACKPLANE_PORT`, `PUBLIC_ORIGINS`, `PUBLIC_ORIGIN` (the first name), `TRUST_LOOPBACK_PROXY=1` and an app-scoped `BACKPLANE_API_KEY`. Put non-secret settings in `env`. These settings ship in the app archive. Keep the root key, deployment credentials and arbitrary user secrets out of it.

The application must use the same backplane identity as its manifest name, bind only to `127.0.0.1:$PORT`, and expose an unauthenticated `GET /readyz` returning 200 when its dependencies are ready. Register its exact HTTPS origins using the SDK included in this checkout. Bundle that SDK when preparing external apps. Published backplane 0.3.0 accepts one origin. For example, inside a deployment-specific app entry point:

```ts
import { connectBackplane } from "defuss-backplane/client";
import { createServer } from "defuss-serve";

const origins = process.env.PUBLIC_ORIGINS!.split(",");
const client = await connectBackplane({
  app: "notes", port: Number(process.env.BACKPLANE_PORT),
  apiKey: process.env.BACKPLANE_API_KEY!,
});
await client.auth.configure({ origins, forwardedHops: 1 });
const server = createServer({
  host: "127.0.0.1", port: Number(process.env.PORT),
  allowedHosts: ["localhost", "127.0.0.1", ...origins.map(o => new URL(o).hostname)],
  trustedProxies: ["127.0.0.1"],
  plugins: [client.auth.proxy(), {
    name: "readiness", routes: [{ path: "/readyz" }],
    async fetch() {
      try {
        await client.auth.status();
        return new Response("ready");
      } catch {
        return new Response("unavailable", { status: 503 });
      }
    },
  }],
});
await server.start();
```

The browser calls the app's same-origin `/auth`, RPC and application routes. Keep service-to-service scheduler callbacks on loopback. Enable one extra forwarded hop only when the immediate trusted gateway overwrites all client forwarding headers. The reference app has both direct-development and gateway modes. [Example server](../examples/linear-clone/src/server/server.ts)

## Renewal, changes and recovery

- Run deployments from one controller state directory. Its per-host lock serializes deploy commands. Preserve the manifest beside your controller backup.
- Run `make deploy-acme-check` after publication to exercise every active hostname with Certbot staging. On the host, inspect `systemctl list-timers backplane-domains.timer` and `journalctl -u backplane-domains.service`. Maintenance runs twice daily, reloads nginx on certificate changes and renews expiring scoped app bot keys. A bot rotation briefly restarts its app.
- To rotate the DNS project token, supply the replacement, run `make deploy`, then `make deploy-acme-check` before revoking the old token. The host copy is root-only at `/var/lib/backplane-acme/dns.ini`.
- Change aliases or move a hostname between apps by editing the manifest and deploying. Only one app may claim a hostname. Removed hostnames stop serving and renewing. Deployment prunes the A records it owns after successful publication. Existing external records stay under their owner's control.
- To retire every public app, keep an explicit `apps: []` manifest and the DNS token for this deploy. The deploy closes 443, stops the public app services and revokes their managed bots. Backplane tenant data remains available. A missing manifest on a previously enrolled controller raises an error.
- A failed readiness, issuance or gateway check restores the preceding app releases and routes. A fresh deployment can leave an A record or already-issued certificate available for retry. An interrupted remote run is recovered at the start of the next domain deploy. App processes may be briefly unavailable during restarts. `make deploy-rollback` switches the **backplane** code slot. To roll back a web app or its alias list, redeploy its previous artifact and manifest.
- Each hostname consumes its own certificate order. For large changes, account for the CA's current issuance limits. [Let's Encrypt rate limits](https://letsencrypt.org/docs/rate-limits/)

## Versions and validation

The controller pins ansible-core 2.21.7 and hetzner.hcloud 7.3.0. The host installs Certbot 5.10.0 and certbot-dns-hetzner-cloud 1.1.0 from a hash-locked Python 3.14 environment. The plugin uses the current Hetzner Cloud API. The example uses its existing defuss-serve 0.5.0 dependency. [Collection](https://github.com/ansible-collections/hetzner.hcloud/releases/tag/7.3.0) · [Certbot](https://pypi.org/project/certbot/5.10.0/) · [DNS plugin](https://pypi.org/project/certbot-dns-hetzner-cloud/1.1.0/)

Local ACME validation used Let's Encrypt's Pebble CA and DNS challenge responder, the pinned Certbot and DNS plugin, and a simulated Hetzner API. It exercised issuance, repeated deployment and renewal across two DNS zones. Three hostname certificates were issued, an unchanged run reused them, and a forced renewal replaced a leaf. The pinned Ansible DNS modules also ran against a local API fixture. Checks covered apex and nested zone records, conflicts, idempotency, external record ownership and removal.

On the branch this deployment was written on, before defuss-auth 0.3.0 removed cookie sign-in, the Ubuntu nginx binary served both aliases of the packaged Linear clone and a separately packaged second app over TLS. The tests verified the CA chain, sign-in and refresh under both aliases, independent host-only cookies, shared member identity, rejection of foreign origins, and rejection of unknown SNI or conflicting Host. Chromium completed sign-in and resumed the session after reload on both aliases. A fresh visit to the second alias showed its sign-in form. The nginx test used an unprivileged local port. On the current release, linear-clone's `tests/hosts.test.ts` checks that both hostnames reach the app, that another Host is refused and that both origins and one forwarded hop are registered; the TLS and nginx checks have not run again. Live Hetzner zone delegation, production CA issuance and the complete VM/systemd rollout need a real deployment.
