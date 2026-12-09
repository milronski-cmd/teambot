# providers (createModelGateway) - integration v2

## Change for contracts v2
- `GenerateRequest.choice` is now in the contract: delete the local `GatewayRequest`. Precedence: `choice` > `model`
  > `role`. Resolve `"role:<role>"` refs anywhere in a choice (primary and fallbacks) through routing.
- `embed(texts, { kind, signal })` returns `Embeddings { vectors, model }`. Remove `embedDetailed()`; `kind` maps to
  the E5 `query:`/`passage:` prefixes. Never mix models inside one call (fallback = whole batch on the next model).
- `ProviderStatus.state` (`ProviderState`) and `benchedUntil` replace the free-text detail as the machine-readable
  field; `detail` stays as an optional human hint. `status()` also lists wired drivers (`kind` cli/acp) with
  `state` not-installed / logged-out from `driver.available()` and their `usageWindows()`.
- Errors carry `code: ModelErrorCode` (contracts) and the `ModelErrorInfo` fields (model, role, retryAt). Keep your
  error classes, but take the codes from the contract and add `structured-output` (responseSchema output that does
  not parse or validate), `invalid-model-ref` and `invalid-request`.
- `GenerateChunk` tool-call: set `invalid: true` (input `{}`) when the model's arguments are not valid JSON.
- Settings: use `ProviderSettings` from contracts (enabled, baseUrl, label, compatible "openai", needsKey). Custom
  ids with `compatible: "openai"` are the user's own endpoints, models referenced as `<id>:<model>`.
- Keys: `getSecret(providerLoginId(id))`, field `PROVIDER_KEY_FIELD` ("apiKey"). Drop the provider-id-as-secret-id
  and the `key` fallback.

## Conventions
- Book usage with `BudgetService.record(agentId, usage, runId)` for every call that has `agentId`; check
  `allow(agentId, estimate)` first and throw `budget-exceeded` when it says no. Nobody else books model usage.
- No `run.*` events from this package (the engine owns them); `system` warnings only (unknown price, bench).

## Finish in-package
- Usage of a stream that fails or is abandoned midway is never booked: book what is known (input tokens at least).
- Custom OpenAI-compatible endpoints: honour `needsKey` (default true for non-local URLs) so status shows `no-key`.
- Lift the auth bench when the key changes (compare a hash of the key on each `getSecret`), not after a fixed 5 min.
- `status()` must not reject as a whole when one `getSecret` throws: that provider becomes `auth-failed`.
- `isLocalUrl`: also IPv6 loopback/ULA/link-local and 0.0.0.0.
- Validate `responseSchema` output against the schema (structured-output error on mismatch).
- Add current models to the price snapshot (claude-sonnet-5-5, claude-opus-5-5, ...) so `allow()` can block them.
- Images: accept only paths under the directories the composition root passes (attachments, agent workspaces).
