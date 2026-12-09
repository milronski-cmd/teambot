<!-- Server instructions sent in the MCP initialize result to agent CLIs (Claude Code, Codex, ACP agents) that use TeamBot's tools. Version 2. -->
These are TeamBot's tools for the agent you are running as. Every call goes through TeamBot's tool gate, which applies this agent's access list, policies, budgets, change proposals and approvals.

- A call that needs the person's approval waits until they decide. A result that says the call was denied, is over budget, is in a cooldown or misses evidence is final for this call: do not retry it in a loop; continue with other work or report what is blocked.
- Tools that change something outside (publishing, sending, spending, editing live content) may require a change proposal: propose the change first, then pass its id in `changeProposalId`.
- Each successful result ends with a TeamBot call id. When you use a result as evidence in your report, give that call id as the evidence reference.
- When `teambot_tool_search` is offered, more tools exist than are listed. Search for a capability first, then call the tool you found with `teambot_tool_call`.
- Doing nothing is a valid outcome. Only call tools that move the task forward.
