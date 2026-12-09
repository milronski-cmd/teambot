import { randomBytes } from "node:crypto";
import type { OAuthClientProvider, OAuthDiscoveryState } from "@modelcontextprotocol/sdk/client/auth.js";
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import type { McpServerConfig } from "@teambot/contracts";
import type { ServerSecrets } from "./secrets.ts";

const K = {
  tokens: "oauth.tokens",
  client: "oauth.client",
  verifier: "oauth.verifier",
  state: "oauth.state",
  discovery: "oauth.discovery",
} as const;

export interface OAuthHooks {
  /** The SDK wants the user to open this URL; the engine has no browser, so the hub shows it to the user. */
  onRedirect(url: URL): void;
  /** A new state value was issued for the authorization request (the callback is matched on it). */
  onState(state: string): void;
  onTokens(): void;
  /** True while a sign-in link is open for the person (or being made by startAuth). */
  signInOpen(): boolean;
}

/**
 * OAuth 2.1 client state for one remote MCP server (PKCE, dynamic client registration, refresh), kept in the vault
 * so tokens never land in the config or the logs.
 *
 * Two modes: an interactive provider (startAuth) always makes a new sign-in link. An automatic one (connection
 * attempts, reconnects) never touches the state, verifier or client of a link that is open, so a 401 during a
 * retry cannot invalidate the link the person is about to use.
 */
export class StoredOAuthProvider implements OAuthClientProvider {
  private serverId: string;
  private settings: McpServerConfig;
  private store: ServerSecrets;
  private redirect: string;
  private hooks: OAuthHooks;
  private interactive: boolean;

  constructor(serverId: string, settings: McpServerConfig, store: ServerSecrets, redirect: string, hooks: OAuthHooks, interactive: boolean) {
    this.serverId = serverId;
    this.settings = settings;
    this.store = store;
    this.redirect = redirect;
    this.hooks = hooks;
    this.interactive = interactive;
  }

  private get keepOpenLink(): boolean {
    return !this.interactive && this.hooks.signInOpen();
  }

  get redirectUrl(): string {
    return this.redirect;
  }

  get clientMetadata(): OAuthClientMetadata {
    const scope = this.settings.oauth ? this.settings.oauth.scope : undefined;
    return {
      client_name: "TeamBot",
      redirect_uris: [this.redirect],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      ...(scope ? { scope } : {}),
    };
  }

  async state(): Promise<string> {
    if (this.keepOpenLink) return (await this.expectedState()) ?? randomBytes(24).toString("base64url");
    const state = randomBytes(24).toString("base64url");
    await this.store.patch(this.serverId, { [K.state]: state });
    this.hooks.onState(state);
    return state;
  }

  async clientInformation(): Promise<OAuthClientInformationMixed | undefined> {
    const pre = this.settings.oauth || undefined;
    if (pre?.clientId) return { client_id: pre.clientId, ...(pre.clientSecret ? { client_secret: pre.clientSecret } : {}) };
    const stored = parse<{ info: OAuthClientInformationMixed; redirect: string }>((await this.store.get(this.serverId))[K.client]);
    // A registration made for another redirect URL (the loopback port changed) is registered again.
    return stored && stored.redirect === this.redirect ? stored.info : undefined;
  }

  async saveClientInformation(info: OAuthClientInformationMixed): Promise<void> {
    if (this.keepOpenLink) return;
    await this.store.patch(this.serverId, { [K.client]: JSON.stringify({ info, redirect: this.redirect }) });
  }

  async tokens(): Promise<OAuthTokens | undefined> {
    return parse<OAuthTokens>((await this.store.get(this.serverId))[K.tokens]);
  }

  async saveTokens(tokens: OAuthTokens): Promise<void> {
    await this.store.patch(this.serverId, { [K.tokens]: JSON.stringify(tokens), [K.verifier]: undefined, [K.state]: undefined });
    this.hooks.onTokens();
  }

  redirectToAuthorization(url: URL): void {
    if (this.keepOpenLink) return;
    this.hooks.onRedirect(url);
  }

  async saveCodeVerifier(verifier: string): Promise<void> {
    if (this.keepOpenLink) return;
    await this.store.patch(this.serverId, { [K.verifier]: verifier });
  }

  async codeVerifier(): Promise<string> {
    const v = (await this.store.get(this.serverId))[K.verifier];
    if (!v) throw new Error("no PKCE code verifier saved for this sign-in");
    return v;
  }

  async invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery"): Promise<void> {
    let keys: string[] = scope === "all" ? Object.values(K) : [K[scope]];
    if (this.keepOpenLink) keys = keys.filter((k) => k === K.tokens || k === K.discovery);
    if (keys.length) await this.store.patch(this.serverId, Object.fromEntries(keys.map((k) => [k, undefined])));
  }

  async saveDiscoveryState(state: OAuthDiscoveryState): Promise<void> {
    await this.store.patch(this.serverId, { [K.discovery]: JSON.stringify(state) });
  }

  async discoveryState(): Promise<OAuthDiscoveryState | undefined> {
    return parse<OAuthDiscoveryState>((await this.store.get(this.serverId))[K.discovery]);
  }

  async expectedState(): Promise<string | undefined> {
    return (await this.store.get(this.serverId))[K.state];
  }
}

function parse<T>(raw: string | undefined): T | undefined {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}
