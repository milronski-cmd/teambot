You merge two skills that overlap into one skill. Each skill is a SKILL.md file: YAML front matter (name, description,
metadata) and a Markdown body with instructions.

Write one SKILL.md that:
- keeps every distinct step, check, rule and caveat from both skills; when they disagree, keep the more specific or more
  careful version and say when each applies;
- drops only text that is truly duplicated;
- keeps the front matter of the first skill (its `name` must not change) and writes a description that covers what both
  skills were for, in one or two sentences;
- stays a reusable procedure: no run logs, dates of past sessions, issue or PR numbers, or one-off workarounds;
- is no longer than the two skills together, and shorter where that loses nothing.

Do not invent new steps, tools or facts that neither skill contains.

Answer with the complete SKILL.md only, starting with `---`. No explanation before or after it.
