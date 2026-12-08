# @teambot/providers

The model layer of TeamBot 5: implements `ModelGateway` (`packages/contracts/src/services.ts`) on the
Vercel AI SDK 7 (`ai`, `@ai-sdk/anthropic`, `@ai-sdk/openai`, `@ai-sdk/google`, `@ai-sdk/xai`,
`@ai-sdk/openai-compatible`). It picks a model per role, falls back along a configured chain on rate limits and
outages, pauses important work instead of dropping to a weaker model, counts cost from a bundled price table,
and embeds text with a local multilingual model.

```ts
import { createModelGateway, isPausedForModel } from "@teambot/providers";

const models = createModelGateway({
  getRouting: () => settings.routingPolicy(),          // RoutingPolicy
  getSecret: (providerId) => vault.getSecret(providerId), // { apiKey } per provider
  getProviders: () => settings.providers,               // enabled / baseUrl / custom endpoints
  events: eventLog,
  budget,
});

for await (const chunk of models.stream({ role: "act", messages, tools, agentId, runId })) { … }
```

## Deps (`ModelGatewayDeps`)
| Dep | Required | What for |
|---|---|---|
| `getRouting()` | yes | `RoutingPolicy` (sync or async). Read on every call, so settings changes apply at once. |
| `getSecret(providerId)` | no | The Vault. Provider ids: `anthropic`, `openai`, `google`, `xai`, `openrouter`, `ollama`, `lmstudio`, `llamacpp`, a custom id, or `openai-compatible:<origin>`. Uses the secret's `apiKey` (or `key`) field. Keys are passed to the SDK client only, never logged or put in events. Base URLs are always passed explicitly too, so `ANTHROPIC_BASE_URL` / `OPENAI_BASE_URL` in the environment can never redirect a vault key. Without it, API providers count as "no-key". |
| `getProviders()` | no | `Settings.providers`: `enabled: false` disables a provider, `baseUrl` overrides the endpoint, and `{ compatible: "openai", baseUrl, label }` adds a custom OpenAI-compatible provider (see contract proposals). |
| `events: EventBus` | no | Publishes `system` warnings: a fallback was taken, work was paused, a model has no known price. |
| `budget: BudgetService` | no | With `agentId` on the request: `allow()` is checked before the call (throws `BudgetExceededError`), `record(agentId, usage, runId)` after it. |
| `prices: PriceList` | no | Operator overrides, keyed `"<provider>:<model>"` or `"<model>"`, USD per million tokens. |
| `languageModel(p, auth)` / `embeddingModel(p, auth)` | no | Replace model construction (tests inject `ai/test` mocks). Return `undefined` for the default. |
| `localEmbedder: LocalEmbedder` | no | Default `createTransformersEmbedder()`: transformers.js, lazy-loaded, cached under `<TEAMBOT_HOME>/models`. |
| `fetch` | no | For `status()` probes of local endpoints (`GET <baseUrl>/models`). |
| `now()`, `maxRetries` (2), `timeouts` | no | Clock; SDK retries on the last candidate only; `firstChunkMs` 120 s, `chunkMs` 60 s, `probeMs` 1.5 s. |

## Model refs
`anthropic:<model>`, `openai:<model>`, `google:<model>`, `xai:<model>`, `openrouter:<vendor>/<model>` (API);
`ollama:<model>`, `lmstudio:<model>`, `llamacpp:<model>`, `openai-compatible:<baseUrl>#<model>` (local when the
host is loopback/LAN; cost 0 — a built-in local provider whose `baseUrl` points off the LAN counts as `api`);
`transformers:<org>/<model>` (local embeddings; letters, digits, `.`, `_`, `-` only, so the id stays inside the model cache); `<custom-id>:<model>` for configured
OpenAI-compatible providers; `cli:<name>` and `acp:<command>` are resolved but never executed here — the engine
runs those through `packages/drivers` (`stream()` throws `RequiresDriverError` when it reaches one).

## Routing
- Precedence: `req.model` (one model, no fallback) > `req.choice` (an agent's own `ModelChoice`) > `req.role`
  (default `act`) from the routing policy.
- A role without its own choice borrows only along `ROLE_INHERITANCE`: `plan`↔`act`, `critic`→`plan`→`act`.
  **`cheap`, `local`, `embedding` and `vision` never borrow**: an unconfigured background role throws
  `NoModelForRoleError` instead of silently running on the expensive main model (the Hermes bug that burned 603M
  tokens). They fall back only along a chain the user configured for that role.
- Fallback triggers: 429, 5xx/529, 408/timeouts (no first chunk in time, stalled stream), network errors, 401/403,
  404. Bad requests (other 4xx) and caller aborts never fall back. Candidates without a key, disabled providers
  and benched models are skipped without a call.
- Benching: a rate-limited model is skipped until `retry-after` (default 60 s), 5xx/timeouts 30 s, unreachable
  local endpoints 15 s, rejected key (401/403) 5 min, unknown model 10 min. In memory only. A key fixed in the vault
  is picked up once the 5-minute bench ends.
- A failure **after** output was streamed throws `ModelStreamError` (the output is already delivered; no retry).
- `pauseInsteadOfWeakerFallback`: when the primary cannot be used, the next candidate is tried only if it is the
  same model on another route (e.g. `anthropic:claude-sonnet-5` → `openrouter:anthropic/claude-sonnet-5`);
  otherwise `PausedForModel { model, role, reason, retryAt, skipped }` is thrown and nothing weaker is called.
  Use `isPausedForModel(err)` to detect it.
- `resolve(role)` applies the same rules without calling a model.

## Cost
`Usage.costUsd` = fresh input × input rate + cached input × cached rate + output × output rate, from
`src/prices.json` (a bundled snapshot; no remote fetch) or `deps.prices`. Dated price changes apply by call date.
Local models cost 0. Unknown API models cost 0 and publish one `system` warning per model.

## Embeddings
`embed(texts, { kind })` uses the `embedding` role; without one, `transformers:Xenova/multilingual-e5-small`
(q8, ~120 MB, downloaded once from the Hugging Face hub into `<TEAMBOT_HOME>/models`; set
`allowDownload: false` to use only files placed there). E5 models get `query: ` / `passage: ` prefixes. After a failed
load (offline, no cached model) calls fail fast for `retryLoadAfterMs` (60 s) before the next load attempt.
Falls back to a provider endpoint (`openai:`, `google:`, `ollama:` …) only when that is in the role's fallback list,
with a warning that the vectors are not comparable. `embedDetailed()` also returns the model that produced them.

## Status
`status()` lists providers from settings and routing (not CLI/ACP drivers; those report via `ExternalAgentDriver`).
`detail` codes: `ok`, `no-key`, `disabled`, `auth-failed` (after a 401/403, or a local probe that rejected the vault
key), `unreachable` (local probe failed; the probe sends the vault key when there is one),
`<kind> until <iso>` (benched), and for `transformers` the per-model load state. `usageWindows` come from
rate-limit response headers (`anthropic-ratelimit-*`, `x-ratelimit-*`); a window is dropped once its reset time has
passed. API providers are never called by `status()`.

## Errors
`PausedForModel`, `ModelUnavailableError` (all candidates failed; `failures`, `retryAt`), `NoModelForRoleError`,
`RequiresDriverError`, `BudgetExceededError`, `ModelStreamError`, `StructuredOutputError` (generate with
`responseSchema` and unparsable output), `InvalidModelRefError`, `InvalidRequestError`. Each has a string `code`.

## Reuse
Price formula and dated price lookup adapted from OpenMausBot `server/prices.ts` / `server/model-prices.ts`, price
data from its `server/model-manifest/model-manifest.json` (Apache-2.0). Fallback triggers, benching and the
rate-limit header windows in `src/health.ts` follow the design of Hermes Agent (MIT; design ported, no code copied).
See `THIRD_PARTY_NOTICES.md`.

## Contract proposals
Marked `// CONTRACT-PROPOSAL:` in `src/`:
1. `GenerateRequest.choice?: ModelChoice` — the agent's own chain and pause flag (today only `model` or `role`).
2. `ModelGateway.embed` should report the model that produced the vectors (`embedDetailed`) and accept
   `{ kind: "query" | "passage" }`.
3. `Settings.providers[id]` gains `compatible?: "openai"` and `label?` for custom OpenAI-compatible endpoints.
4. The gateway's error codes (`paused-for-model`, `model-unavailable`, `requires-driver`, `budget-exceeded`, …)
   belong in contracts so the engine can branch on them without importing this package.

## Nog niet gedaan
- Anthropic prompt caching (`cache_control`) and per-role reasoning/thinking settings.
- Cache-write surcharges, API embedding costs and provider-reported costs (OpenRouter `usage.cost`) are not counted.
- `responseSchema` output is parsed as JSON but not validated against the schema.
- Bench state and usage windows live in memory and are lost on restart; no credential pools (one key per provider).
- Prices for models missing from the bundled snapshot (e.g. `claude-sonnet-5-5`, `claude-opus-5-5`) must be added
  as overrides; there is no price-update mechanism.
- `status()` does not validate API keys up front; an invalid key shows as `auth-failed` after the first call.
- No built-in Bedrock / Azure / Vertex / Mistral / Groq providers (Groq, DeepSeek etc. work as custom
  OpenAI-compatible ids once contract proposal 3 lands).
- Images are read from local paths only (the contract has no URL form).
- `run.usage` events are not published here (the engine owns `run.*`); usage goes to `BudgetService`.
- Usage of a stream that fails mid-way (`ModelStreamError`) or that the caller stops reading early is not recorded:
  the provider reports usage only at the end of a completed stream.
- A tool call whose arguments are not valid JSON (the AI SDK marks it `invalid`) reaches the engine with
  `input: {}`; the contract has no way to flag it. The ToolGate's input validation is what catches it.
- `critic` borrows the `plan`/`act` model when it has no choice of its own. The "critic on a different provider"
  rule is not enforced here; the decision council should compare `resolve("critic")` with `resolve("plan")`.
- The transformers.js download path is not covered by tests (network); a live test runs only when
  `<TEAMBOT_HOME>/models/Xenova/multilingual-e5-small` exists. The user's llama.cpp endpoint needs a key, so the
  real-SDK path is tested against a loopback OpenAI-compatible server instead.
