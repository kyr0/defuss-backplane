/** VERIFIED: scripts/e2e-admin.ts visits every view. The contract between the shell and a service's views. A view
 * renders its page once per visit (`render`), then `mount` feeds its grids and pickers and binds the parts that
 * change; everything `mount` starts ends with `signal`, which aborts when the reader leaves. Why render once: a grid's
 * or picker's runtime builds rows and popups inside the markup, which re-rendering the page would remove, so only the
 * small regions `mount` binds re-render. */
import type { VNodeChild } from "defuss-morph";
import type { Route } from "./store.ts";

export type View = {
  render(route: Route): VNodeChild;
  mount?(el: HTMLElement, route: Route, signal: AbortSignal): void | Promise<void>;
};

/** Where a route's view is registered: `backplane:<page>`, `app:<page>`, `tenant:<page>` and `tenant:<page>:bucket`. */
export function viewKey(route: Route, backplane: string) {
  if (route.app === backplane) return "backplane:" + route.page;
  if (!route.tenant) return "app:" + route.page;
  return "tenant:" + route.page + (route.bucket ? ":bucket" : "");
}
