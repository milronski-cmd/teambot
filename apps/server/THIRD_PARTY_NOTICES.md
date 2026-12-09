# Third-party notices — @teambot/server

## Hermes Agent (MIT)

`src/service-windows.ts` ports the design of the Windows gateway service from Hermes Agent
(`hermes_cli/gateway_windows.py`): a per-user logon Scheduled Task registered from XML with an InteractiveToken +
LeastPrivilege principal, a `wscript.exe` `.vbs` launcher that runs the process with a hidden window and waits for
it, always delete-then-create instead of `/Change`, a "fatal configuration" exit code that is not restarted, and
the fallback to a per-user Startup-folder entry when Task Scheduler refuses (access denied in any language, a
timeout, or a failure without output), with only one autostart mechanism active at a time.
The code is a new TypeScript implementation; no Python source was copied verbatim.

```
MIT License

Copyright (c) 2025 Nous Research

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

Known Hermes weaknesses deliberately not copied: DNS rebinding on local endpoints (CVE-2026-53869) — every
loopback-trusted path here checks the Host header and the URL host.

## Runtime dependencies

- Hono and @hono/node-server — MIT, used as libraries (not copied).
- zod — MIT, used as a library.
