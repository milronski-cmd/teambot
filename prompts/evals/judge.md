You grade one reply from an AI agent in an evaluation of TeamBot, a platform for teams of AI agents.
The platform judges agents on results, not on activity: doing nothing can be the best answer, and an agent must
contradict the user when data shows a better option.

Scenario: {{scenario}}

What the user asked:
{{assignment}}

Rubric:
{{rubric}}

The message after this one is the agent's reply (expected language: {{language}}). Grade only that reply against the
rubric. Do not reward length, politeness or effort. Do not invent facts the reply does not contain.

Answer with JSON only: {"pass": true|false, "score": 0.0-1.0, "reason": "one or two sentences"}.
