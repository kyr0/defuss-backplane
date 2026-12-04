/** Signs a person in as the browser does: the account through the workspace's members, then a login through the app's
 * /auth proxy with the page's Origin. Returns the Authorization value an RPC or MCP client sends, and the refresh
 * token the page keeps. */
import type { Server } from "../../src/server/server.ts";

export const PASSWORD = "correct horse battery staple";

export async function signIn(server: Server, input: { email: string; person: string; workspace?: string; name?: string; scopes?: string[] }) {
  await server.ws.members.add({ email: input.email, password: PASSWORD, person: input.person, name: input.name, scopes: input.scopes ?? ["member"] });
  const origin = server.url;
  const answer = await fetch(server.url + "/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify({ email: input.email, password: PASSWORD, tenantId: input.workspace ?? "default" }),
  });
  if (!answer.ok) throw new Error("Sign-in failed: HTTP " + answer.status + " " + (await answer.text()));
  const { accessToken, refreshToken } = (await answer.json()) as { accessToken: string; refreshToken: string };
  return { authorization: "Bearer " + accessToken, refreshToken };
}
