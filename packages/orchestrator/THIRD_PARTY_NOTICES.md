# Third-party notices — @teambot/orchestrator

No third-party source code is copied or ported into this package.

Design ideas (no code) were taken from:
- OpenMausBot (Apache-2.0, Copyright Milind Soni and OpenMausBot contributors): chief of staff as single point of
  contact, server-side dispatch of work with one owner, results with evidence; and its known issues #6422 and #6103,
  which this package is designed to avoid.
- Hermes Agent (MIT, Copyright (c) 2025 Nous Research): kanban-style waiting for all subtasks and task claims.

Runtime dependency: `yaml` (ISC) for agent definition front matter.
