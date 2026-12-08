<!--
Sent in the user message when a resumed CLI session keeps the system prompt it started with (so the cached prefix
stays byte-identical) while the agent's instructions have changed since. Variables: {{system}} = the new instructions.
-->
Your standing instructions changed since this conversation started. Follow this version from now on; it replaces the earlier one.

<updated-instructions>
{{system}}
</updated-instructions>
