# TeamBot 5

Je eigen team van AI-agents, lokaal op je eigen pc. Een chef-staf verdeelt het werk over specialisten, die skills
aantoonbaar gebruiken, je tegenspreken als de data een beter antwoord geven, en alleen iets veranderen als daar een
reden en bewijs voor is.

Status: alpha, alleen voor Windows. De installer staat bij [Releases](https://github.com/milronski-cmd/teambot/releases)
en is nog niet ondertekend. Hoe je TeamBot gebruikt: [`docs/HANDLEIDING.md`](docs/HANDLEIDING.md); wat nog niet kan,
staat in [hoofdstuk 18](docs/HANDLEIDING.md#18-wat-nog-niet-kan). Plan: `docs/PLAN.md`. Regels voor ontwikkelaars en
agents: `AGENTS.md`.

Zelf bouwen, met Node.js 26 en pnpm 12:

```
pnpm install
pnpm typecheck
pnpm test
pnpm dev        # start de Engine (apps/server)
```
