import type { Ctx } from "./context.ts";
import { sha256 } from "./text.ts";

export const REDDIT_TOKEN_URL = "https://www.reddit.com/api/v1/access_token";

async function vaultSecret(ctx: Ctx, service: string): Promise<Record<string, string> | undefined> {
  const vault = ctx.deps.vault;
  if (!vault) return undefined;
  try {
    const login = vault.logins().find((l) => l.service.toLowerCase() === service && l.status !== "expired" && l.status !== "error");
    return login ? await vault.getSecret(login.id) : undefined;
  } catch {
    return undefined;
  }
}

/** GitHub token: the first usable login with service "github" whose secret has token, apiKey or access_token. */
export async function githubToken(ctx: Ctx): Promise<string | undefined> {
  const secret = await vaultSecret(ctx, "github");
  return secret?.token ?? secret?.apiKey ?? secret?.access_token ?? undefined;
}

/**
 * Reddit app-only OAuth (client_credentials) for the login with service "reddit" whose secret has clientId and
 * clientSecret (or client_id / client_secret). The token is kept in memory until a minute before it expires; it is
 * only ever sent to Reddit.
 */
export function createRedditAuth(ctx: Ctx): (signal?: AbortSignal) => Promise<string | undefined> {
  let cached: { key: string; token: string; expiresAt: number } | undefined;
  return async (signal) => {
    const secret = await vaultSecret(ctx, "reddit");
    const clientId = secret?.clientId ?? secret?.client_id;
    const clientSecret = secret?.clientSecret ?? secret?.client_secret;
    if (!clientId || !clientSecret) return undefined;
    const key = sha256(`${clientId}:${clientSecret}`);
    const nowMs = ctx.now().getTime();
    if (cached && cached.key === key && cached.expiresAt - 60_000 > nowMs) return cached.token;
    const res = await ctx.http.postForm<{ access_token?: string; expires_in?: number; error?: string }>(
      REDDIT_TOKEN_URL,
      { grant_type: "client_credentials" },
      { headers: { authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}` }, ...(signal ? { signal } : {}) },
    );
    if (!res.access_token) throw new Error(`Reddit returned no access token${res.error ? ` (${res.error})` : ""}`);
    cached = { key, token: res.access_token, expiresAt: nowMs + Math.max(60, res.expires_in ?? 3600) * 1000 };
    return res.access_token;
  };
}
