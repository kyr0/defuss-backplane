/** VERIFIED: scripts/e2e-admin.ts opens a cache bucket through it. The bucket field of a service's list page: an
 * autocomplete over the tenant's buckets of that service, narrowed by the typed prefix and paged from the catalog.
 * Picking a name, or Enter on a typed one, opens that bucket. Why beside the sidebar's tree: the tree shows each
 * service's first 50 buckets, and a tenant may hold thousands. */
import { api } from "./client.ts";
import { Picker, suggest } from "./parts.tsx";
import { type BucketService, go, type Route } from "./store.ts";

export const BucketPicker = ({ label, empty }: { label: string; empty: string }) => (
  <Picker id="bucket-picker" label={label} placeholder={label} empty={empty} />
);

export function mountBucketPicker(el: HTMLElement, route: Route, service: BucketService, signal: AbortSignal) {
  const { app, tenant } = route;
  return suggest(
    el.querySelector<HTMLElement>("#bucket-picker"),
    (prefix, after) => api().catalog.buckets({ app, tenant }, { service, prefix, after, limit: 20 }),
    (bucket) => go({ app, tenant, page: service, bucket }),
    signal,
  );
}
