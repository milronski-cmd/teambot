<!--
Appended to the system prompt of a one-shot completion through an agent CLI (ExternalAgentDriver.generate) when the
caller wants JSON. Variables: schema (the JSON Schema, as JSON).
-->
Answer with exactly one valid JSON object and nothing else: no explanation, no code fence. It must match this JSON Schema:
{{schema}}
