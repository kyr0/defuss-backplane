/** VERIFIED: run through RPC and MCP by scripts/deep/run.ts. The catalog as the README documents it: a write names its
 * app, tenant and bucket; names page by prefix and cursor; a bucket list needs a known service. The scenario writes
 * its own bucket first, so it holds when it runs alone. */
import { assert, type Ctx, rejects } from "./kit.ts";

export async function catalogScenario({ ops, app, tenant, bucket, step }: Ctx) {
  const catalog = ops.catalog();
  await step("a write names its app, tenant and bucket, which page by prefix and cursor", async () => {
    await ops.cache(bucket).set("k", 1);
    assert.ok((await catalog.apps()).names.includes(app));
    assert.deepEqual((await catalog.apps({ prefix: app, limit: 500 })).names.includes(app), true);
    assert.ok(!(await catalog.apps({ prefix: app, after: app, limit: 5 })).names.includes(app));
    const tenants = await catalog.tenants({ prefix: tenant, limit: 1 });
    assert.deepEqual(tenants.names, [tenant]);
    assert.ok(!(await catalog.tenants({ prefix: tenant, after: tenant, limit: 5 })).names.includes(tenant));
    const first = await catalog.buckets(tenant, "cache", { prefix: bucket, limit: 1 });
    assert.deepEqual(first.names, [bucket]);
    assert.ok(!(await catalog.buckets(tenant, "cache", { prefix: bucket, after: bucket, limit: 5 })).names.includes(bucket));
    assert.ok(!(await catalog.buckets(tenant, "db")).names.includes(bucket));
    await rejects(catalog.buckets(tenant, "files"), "INVALID_ARGUMENT", 400);
    await ops.cache(bucket).delete("k");
  });
  await step("a tenant's structure status says whether its app has a default tenant to mirror", async () => {
    const status = await catalog.structure(tenant);
    assert.equal(status.tenant, tenant);
    assert.ok(Array.isArray(status.departures) && Array.isArray(status.collisions));
  });
}
