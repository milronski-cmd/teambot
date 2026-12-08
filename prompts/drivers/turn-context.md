<!--
Per-turn context (memory recall, task contract, current state) that changes every turn. It goes in the user message,
after the stable system prompt and tools, never in the system prompt. Variables: {{context}}.
-->
<turn-context>
{{context}}
</turn-context>
