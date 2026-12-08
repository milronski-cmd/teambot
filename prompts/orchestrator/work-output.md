# Output format
End your answer with exactly one fenced ```json block that matches this JSON Schema:

{{schema}}

Rules for `outcome`:
- `succeeded`: the done-when conditions are met; `evidence` holds the proof (data, links, files, measurements).
- `nothing-needed`: you checked and nothing should change; `summary` gives the reason and `evidence` the data.
- `partially`: some conditions are met; `summary` says what is missing.
- `needs-decision`: the user must choose; `summary` lists the options with your advice.
- `delegate`: hand parts to colleagues in `subtasks` (delegation allowed: {{delegation}}).
- `ask-user`: you need something only the user can give; put one clear question in `question`.
- `stuck` or `failed`: you could not do it; `summary` says why.

Evidence items are real: never invent numbers, links or sources.
