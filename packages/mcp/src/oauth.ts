import { randomBytes } from "node:crypto";
import type { OAuthClientProvider, OAuthDiscoveryState } from "@modelcontextprotocol/sdk/client/auth.js";
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import type { SecretStore } from "./secrets.ts";
import type { McpServerSettings } from "./types.ts";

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
}

/**
 * OAuth 2.1 client state for one remote MCP server (PKCE, dynamic client registration, refresh), kept in the
 * SecretStore (the Vault when there is one) so tokens never land in the config or the logs.
 */
export class StoredOAuthProvider implements OAuthClientProvider {
  private serverId: string;
  private settings: McpServerSettings;
  private store: SecretStore;
  private redirect: string;
  private hooks: OAuthHooks;

  constructor(serverId: string, settings: McpServerSettings, store: SecretStore, redirect: string, hooks: OAuthHooks) {
    this.serverId = serverId;
    this.settings = settings;
    this.store = store;
    this.redirect = redirect;
    this.hooks = hooks;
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
    this.hooks.onRedirect(url);
  }

  async saveCodeVerifier(verifier: string): Promise<void> {
    await this.store.patch(this.serverId, { [K.verifier]: verifier });
  }

  async codeVerifier(): Promise<string> {
    const v = (await this.store.get(this.serverId))[K.verifier];
    if (!v) throw new Error("no PKCE code verifier saved for this sign-in");
    return v;
  }

  async invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery"): Promise<void> {
    const keys = scope === "all" ? Object.values(K) : [K[scope]];
    await this.store.patch(this.serverId, Object.fromEntries(keys.map((k) => [k, undefined])));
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
