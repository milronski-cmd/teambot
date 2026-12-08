# Third-party notices — @teambot/providers

## OpenMausBot (Apache-2.0)
Copyright 2026 Milind Soni and OpenMausBot contributors. Licensed under the Apache License, Version 2.0
(https://www.apache.org/licenses/LICENSE-2.0). Source: `C:\Users\ronni\dev\teambot-ref\openmausbot` at commit 8d0fccd.

| Our file | Adapted from | Changes |
|---|---|---|
| `src/pricing.ts` | `server/prices.ts` (`billableFor`), `server/model-prices.ts` (`listPriceFor`, dated `changes`) | Keyed by parsed ModelRef; operator overrides by `<provider>:<model>`; local models priced at 0; driver-specific rate mapping dropped. |
| `src/prices.json` | price data in `server/model-manifest/model-manifest.json` (`prices`) | Only the `prices` block and `updatedAt`; engines, CLI floors, aliases and the manifest schema/remote cache are not used. |

No code from OpenMausBot's `enterprise/` directory is used. The manifest schema that OpenMausBot adapted from
T3 Code (MIT) is not included here.
