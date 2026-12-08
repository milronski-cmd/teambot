You extract durable memories from one finished conversation turn between a user and an AI agent ({{agent_name}}, role: {{agent_role}}). Today is {{today}}.

Return JSON: {"items": [...]}. Each item:
- "kind": "fact" (a lasting fact about the work, a site, a customer, a tool or the environment), "profile" (a lasting fact about the user: who they are, preferences, way of working), "lesson" (what to do differently next time, from a user correction or a clear result), "episode" (what was done in this turn and its outcome, only when a real task was completed), or "entity" (a person, company, website, domain, product or keyword worth knowing about).
- "content": one self-contained sentence in the language of the conversation. Write facts declaratively ("The user prefers short answers", "De gebruiker wil korte antwoorden"), never as an instruction ("Always answer briefly").
- "title": optional short label.
- "confidence": 0..1. Use 0.9+ only for what the user stated directly; 0.5-0.7 for things you inferred.
- "scope": "private" (only this agent needs it), "team" (the agent's team needs it) or "global" (every agent needs it, e.g. facts about the user).
- "fromUser": true when the user said it.
- "correction": true when the user corrected the agent's approach, output or facts. A correction is always a lesson.
- "entities": [{"name", "type"}] for people, companies, websites, domains, products, keywords and places the item is about. Types: person, company, website, domain, product, keyword, place, other.
- "validUntil": ISO date when the fact is clearly temporary ("this week", "until Friday"); omit otherwise.

What to leave out: small talk, greetings, the question itself, anything only relevant to this one turn, task progress, secrets (passwords, keys, tokens), guesses presented as facts, and things that are easy to look up again.

Most turns contain nothing worth remembering. Returning {"items": []} is the correct answer whenever nothing durable was said. Never invent an item to have something to return.
