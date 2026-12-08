# Third-party notices — @teambot/security

## Adapted code
| Our file | Source | Licence |
|---|---|---|
| `src/redact.ts` (`redactValues`: mask held secret values in one pass, longest form first, escaped literally) | OpenMausBot `server/secret-vault.ts` (`scrub`) | Apache-2.0, Copyright Milind Soni and OpenMausBot contributors |
| `src/redact.ts` (`secretForms`: also mask JSON-, HTML-, URL- and form-encoded forms of a secret) | OpenMausBot `server/vault-store.ts` (`secretForms`, `htmlEscaped`) | Apache-2.0, Copyright Milind Soni and OpenMausBot contributors |

## Designs used as reference (no code copied)
- OpenMausBot (Apache-2.0): `server/vault-store.ts` (vault sealed under its own key, AES-256-GCM),
  `server/always-allow.ts` (remembered grants; removal always takes effect), `server/agent-tool-policy.ts`.
- Hermes Agent (MIT, Copyright (c) 2025 Nous Research): `approval/gate.py` (do not re-ask a call the person just
  denied; approval settings cannot be switched off by the agent), `agent/vault_store.py` (vault key outside config).
- Bloks (FSL-1.1): ideas only — deny wins over allow, SHA-256 hash-chained ledger with `verify`. No Bloks code.
