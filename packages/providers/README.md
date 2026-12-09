# @teambot/providers

The model layer of TeamBot 5: implements `ModelGateway` (`packages/contracts/src/services.ts`, contracts v2) on the
Vercel AI SDK 7 (`ai`, `@ai-sdk/anthropic`, `@ai-sdk/openai`, `@ai-sdk/google`, `@ai-sdk/xai`,
`@ai-sdk/openai-compatible`). It picks a model per role or per agent, falls back along a configured chain on rate
limits and outages, pauses important work instead of dropping to a weaker model, books cost against agent budgets,
validates structured output, and embeds text with a local multilingual model.

```ts
import { createModelGateway } from "@teambot/providers";
import { modelErrorCode } from "@teambot/contracts";

const models = createModelGateway({
  getRouting: () => settings.routing,
  getProviders: () => settings.providers,
  getSecret: (loginId) => vault.getSecret(loginId), // the gateway asks for providerLoginId(id) itself
  events: eventLog,
  budget,
  drivers,                                            // createDrivers() from @teambot/drivers
  imageDirs: () => [attachmentsDir, ...agentWorkspaces()],
  db,
  now: clock,
});

for await (const chunk of models.stream({ choice: agent.model, messages, tools, agentId, runId, taskId })) { … }
```

## Deps (`ModelGatewayDeps`)
| Dep | Required | What for |
|---|---|---|
| `getRouting()` | yes | `RoutingPolicy` (sync or async). Read on every call, so settings changes apply at once. |
| `getSecret(loginId)` | no | `Vault.getSecret`. The gateway calls it with `providerLoginId(id)` (`provider-anthropic`, `provider-<custom id>`, `provider-openai-compatible:<origin>`) and reads only the `apiKey` field (`PROVIDER_KEY_FIELD`). **Pass the vault function as is; do not add the prefix again.** Keys go to the SDK client only, never into logs or events. Base URLs are always passed explicitly, so `ANTHROPIC_BASE_URL` / `OPENAI_BASE_URL` in the environment can never redirect a vault key. |
| `getProviders()` | no | `Settings.providers` (contract `ProviderSettings`): `enabled: false` disables a provider, `baseUrl` overrides the endpoint, `{ compatible: "openai", baseUrl, label, needsKey }` adds the user's own OpenAI-compatible endpoint. |
| `events: EventBus` | no | `system` notices only (fallback taken, model benched, work paused, unknown price, usage not bookable). No `run.*` events: the engine owns those. |
| `budget: BudgetService` | no | With `agentId` on the request: `allow(agentId, estimateUsd)` before the call (estimate = prompt tokens × input rate of the primary), `record(agentId, usage, runId)` after it, also for failed or abandoned streams. |
| `drivers` | no | The wired `ExternalAgentDriver`s (array or getter). `status()` lists them; `resolve`/`stream` skip a `cli:`/`acp:` candidate whose driver is not installed, logged out or missing. `available()` is cached for 60 s and times out after `timeouts.driverMs` (20 s). |
| `locale` | no | Getter for Settings.locale, read when a notice is written: the language of the `system` notices (`i18n/*.json`, failure kinds in words). Default Dutch. |
| `imageDirs` | no | Directories image parts may be read from (array or getter). Without it every image part is refused. |
| `db: Db` | no | Persists benches and rate-limit windows (table `providers_health`) so a restart does not hammer a rate-limited provider. Rejected-key verdicts are never persisted. |
| `modelsDir` | no | Cache of the default local embedder; default `<TEAMBOT_HOME>/models`. |
| `prices: PriceList` | no | Operator overrides, keyed `"<provider>:<model>"` or `"<model>"`, USD per million tokens. |
| `languageModel(p, auth)` / `embeddingModel(p, auth)` | no | Replace model construction (tests inject `ai/test` mocks). Return `undefined` for the default. |
| `localEmbedder: LocalEmbedder` | no | Default `createTransformersEmbedder()`: transformers.js, lazy-loaded. |
| `fetch` | no | Used by `status()` for key checks and local endpoint probes. |
| `now: Clock`, `maxRetries` (2), `timeouts` | no | `firstChunkMs` 120 s, `chunkMs` 60 s, `probeMs` 1.5 s, `driverMs` 20 s. SDK retries happen on the last candidate only. |

## Model refs
`anthropic:<model>`, `openai:<model>`, `google:<model>`, `xai:<model>`, `openrouter:<vendor>/<model>`,
`groq:<model>`, `mistral:<model>`, `deepseek:<model>` (API); `ollama:<model>`, `lmstudio:<model>`,
`llamacpp:<model>`, `openai-compatible:<baseUrl>#<model>` (local when the host is loopback, LAN, link-local, IPv6
ULA or `0.0.0.0`; cost 0); `<custom-id>:<model>` for configured OpenAI-compatible endpoints;
`transformers:<org>/<model>` (local embeddings); `role:<role>` (that role's routing chain, anywhere in a choice);
`cli:<name>` and `acp:<command>` are resolved but run by the engine through `@teambot/drivers` (`stream()` throws
`requires-driver` when it reaches one that is available).

## Routing
- Precedence: `req.choice` (an agent's `ModelChoice`) > `req.model` > `req.role` (default `act`).
- `role:<role>` refs expand to that role's chain (primary and fallbacks, recursively). A role primary brings that
  role's pause flag along. An unconfigured role in a fallback is skipped and listed in the failures; as primary it
  throws `no-model-for-role`. Cycles throw `invalid-model-ref`.
- A role without its own choice borrows only along `ROLE_INHERITANCE`: `plan`↔`act`, `critic`→`plan`→`act`.
  **`cheap`, `local`, `embedding` and `vision` never borrow**: an unconfigured background role does not silently
  run on the expensive main model (the Hermes bug that burned 603M tokens).
- Fallback triggers: 429, 5xx/529, 408/timeouts, network errors, 401/403, 404. Bad requests (other 4xx) throw
  `invalid-request` and never fall back; caller aborts are rethrown. Candidates without a key, disabled providers,
  benched models and unavailable drivers are skipped without a call.
- Benching: rate limit until `retry-after` (default 60 s), 5xx/timeouts 30 s, unreachable endpoint 15 s, unknown
  model 10 min. A rejected key (401/403) benches the provider **until the key changes** (a salted hash of the key is
  compared on every lookup), and is tried again after 1 h in case the 401 was transient.
- A failure **after** output was streamed throws `model-stream-error` (output already delivered; no retry).
- `pauseInsteadOfWeakerFallback`: when the primary cannot be used, the next candidate is tried only if it is the
  same model on another route; otherwise `paused-for-model { model, role, reason, retryAt, skipped }` is thrown.

## Cost and budgets
`Usage.costUsd` = fresh input × input rate + cache reads × cached rate + cache writes × write rate + output × output
rate, with long-context tiers (e.g. above 200k input tokens) from `src/prices.json` (bundled snapshot dated
2026-12-09, current Claude 5.5 / Mythos models included) or `deps.prices`. OpenRouter calls ask for usage
accounting and book the cost OpenRouter reports. Anthropic calls use automatic prompt caching (`cache_control`).
Local models cost 0; unknown API models cost 0 and publish one `system` warning per model.
A stream that fails or is abandoned after the model started generating books an estimate (prompt chars / 4 as
input, streamed chars / 4 as output); the provider bills that call even though it never reported usage.

## Structured output and tool calls
`generate()` with `responseSchema` compiles the JSON Schema first (an unsupported schema throws `invalid-request`
before any call), then parses and validates the output; a mismatch throws `structured-output` with `issues`.
A tool call whose arguments are not a JSON object arrives as `{ input: {}, invalid: true }`.

## Embeddings
`embed(texts, { kind, signal })` returns `{ vectors, model }` from the `embedding` role; without one,
`transformers:Xenova/multilingual-e5-small` (q8, ~130 MB with its tokenizer, downloaded once from the Hugging Face hub
into `modelsDir`). `allowModelDownload` (the composition root passes Settings.embeddings.allowModelDownload, off by
default) is read on every use; off, only files already there are used and no request leaves (transformers.js
`env.fetch` refuses). A model that is not on disk is never waited for: `embed` fails at once (callers fall back to
keywords) and, when allowed, the download runs in the background. `localEmbedding` (`status`, `download`, `apply`)
serves GET /embeddings/model; `apply()` starts or aborts the download after a settings change. E5 models (local or behind an endpoint) get
`query: ` / `passage: ` prefixes. Fallback re-embeds the whole batch on the next model, with a warning that the
vectors are not comparable; models are never mixed in one result.

## Status
`status()` never rejects as a whole. Rows: providers from settings and routing, the local embedder, and every wired
driver. `state`: `ok`, `no-key` (custom endpoints honour `needsKey`, default true for non-local URLs), `disabled`,
`auth-failed` (vault error, rejected key; `benchedUntil` = next retry), `unreachable`, `benched` (`benchedUntil`),
`not-installed` / `logged-out` (drivers). API keys are checked with one free request per provider per key
(`GET /models`, OpenRouter `GET /key`), cached 6 h after success; a successful call also counts. `usageWindows`
come from rate-limit headers (`anthropic-ratelimit-*`, `x-ratelimit-*`) and, for drivers, `usageWindows()`.

## Errors
Every error has `code: ModelErrorCode` and the `ModelErrorInfo` fields: `PausedForModel`, `ModelUnavailableError`
(`failures`, `retryAt`), `NoModelForRoleError`, `RequiresDriverError`, `BudgetExceededError`, `ModelStreamError`
(`usage` = what was booked), `StructuredOutputError` (`text`, `issues`), `InvalidModelRefError`,
`InvalidRequestError`.

## Reuse
Price formula and dated price lookup adapted from OpenMausBot `server/prices.ts` / `server/model-prices.ts`, price
data from its `server/model-manifest/model-manifest.json` (Apache-2.0). Fallback triggers, benching and the
rate-limit header windows in `src/health.ts` follow the design of Hermes Agent (MIT; design ported, no code copied).
See `THIRD_PARTY_NOTICES.md`.

## Nog niet gedaan
Needs another package, a contract change or external setup:
- **Composition root (apps/server)** must pass `getSecret` as `(loginId) => vault.getSecret(loginId)` (no second
  `provider-` prefix), `imageDirs` (attachments + agent workspaces; without it images are refused), `drivers`,
  `db` and `modelsDir`.
- **Per-role reasoning/thinking effort**: needs a contract field (e.g. `ModelChoice.effort`); not guessed here.
- **API embedding cost is not booked**: `embed()` has no `agentId` in the contract. Proposal: `embed(texts, { kind,
  signal, agentId, runId })`.
- **Bedrock / Azure / Vertex**: need new SDK dependencies and non-API-key credentials (AWS keys, service
  accounts) that `ProviderSettings` and the vault login do not model. Groq, Mistral and DeepSeek are built in.
- **Credential pools** (several keys per provider): the contract has one vault login per provider.
- **Price updates**: there is no update mechanism (no extra cloud services); `Settings` has no field for price
  overrides yet, so `deps.prices` can only be set by the composition root.
- **Image URLs**: the contract's image part has a local path only.
- **Critic on a different provider** is the decision council's rule (compare `resolve("critic")` with
  `resolve("plan")`); this package only resolves.
- The transformers.js download itself is not tested (network). The offline failure path is tested with the real
  loader; a live test runs only when `<TEAMBOT_HOME>/models/Xenova/multilingual-e5-small` exists.
