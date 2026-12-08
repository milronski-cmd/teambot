# Third-party notices for @teambot/web

This package is part of TeamBot (Apache-2.0). It adapts the code listed below. npm dependencies keep their own
licences in `node_modules` and are not listed here.

## OpenMausBot (Apache-2.0)

Copyright 2026 Milind Soni and OpenMausBot contributors. Licensed under the Apache License, Version 2.0
(https://www.apache.org/licenses/LICENSE-2.0). Nothing was taken from OpenMausBot's `enterprise/` folder, and none of
its branding is used.

| Our file | Adapted from | What changed |
| --- | --- | --- |
| `src/lib/markdown-stream-blocks.ts` | `src/lib/markdown-stream-blocks.ts` | Trimmed to block splitting and the open-fence check; list/table piece streaming and fence-closing helpers dropped. |
| `src/live/live-replies.ts` | `src/state/live-reply.ts` (design) | Rewritten for TeamBot's event contract (`run.text` keyed by `messageId`, `message.created` settles), plus gap handling after an SSE reconnect. |

Both OpenMausBot files in turn adapt T3 Code (below), as stated in OpenMausBot's NOTICE.

## T3 Code (MIT)

The streaming-reply design and Markdown block splitting above adapt T3 Code's chat timeline and provider text-delta
coalescing.

```
MIT License

Copyright (c) 2026 T3 Tools Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## shadcn/ui (MIT)

`src/components/ui/{badge,button,card,dialog,input,progress,skeleton,switch,tabs}.tsx` are adapted from shadcn/ui
component sources (copied in, restyled with TeamBot's design tokens).

```
MIT License

Copyright (c) 2023 shadcn

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

No code from Bloks, OpenBot, OpenClaw or Grok Bot is included.
