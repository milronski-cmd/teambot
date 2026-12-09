# Third-party notices — @teambot/providers

## OpenMausBot (Apache-2.0)
Copyright 2026 Milind Soni and OpenMausBot contributors. Licensed under the Apache License, Version 2.0
(https://www.apache.org/licenses/LICENSE-2.0). Source: `C:\Users\ronni\dev\teambot-ref\openmausbot` at commit 8d0fccd.

| Our file | Adapted from | Changes |
|---|---|---|
| `src/pricing.ts` | `server/prices.ts` (`billableFor`), `server/model-prices.ts` (`listPriceFor`, dated `changes`) | Keyed by parsed ModelRef; operator overrides by `<provider>:<model>`; local models priced at 0; cache-write rate and long-context tiers added; driver-specific rate mapping dropped. |
| `src/prices.json` | price data in `server/model-manifest/model-manifest.json` (`prices`) | Only the `prices` block; engines, CLI floors, aliases and the manifest schema/remote cache are not used. Entries for Claude 5.5 / Mythos / 4.6–4.8 models, cache-write rates and tiers were added from the providers' published price lists (2026-11-03), not from OpenMausBot. |

No code from OpenMausBot's `enterprise/` directory is used. The manifest schema that OpenMausBot adapted from
T3 Code (MIT) is not included here.

## Hermes Agent (MIT)
MIT License, Copyright (c) 2025 Nous Research. Source: `C:\Users\ronni\dev\teambot-ref\hermes-agent`.

| Our file | Design ported from | Changes |
|---|---|---|
| `src/health.ts` | fallback providers (429/5xx/401/404 triggers, benching with retry-after), `agent/rate_limit_tracker.py` (`x-ratelimit-*` windows) | Rewritten in TypeScript on AI SDK errors; adds Anthropic `anthropic-ratelimit-*` headers; benches per model ref, network failures per provider; no credential pools. Hermes' auxiliary-model fallback to the main model is deliberately not reproduced. |

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated
documentation files (the "Software"), to deal in the Software without restriction, including without limitation the
rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit
persons to whom the Software is furnished to do so, subject to the following conditions: The above copyright notice
and this permission notice shall be included in all copies or substantial portions of the Software. THE SOFTWARE IS
PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED.
