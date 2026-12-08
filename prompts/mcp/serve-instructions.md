<!-- Server instructions sent in the MCP initialize result to agent CLIs (Claude Code, Codex, ACP agents) that use TeamBot's tools. Version 1. -->
These are TeamBot's tools for the agent you are running as. Every call goes through TeamBot's tool gate, which applies this agent's access list, policies, budgets and approvals.

- A result that says a call is waiting for approval, was denied, is over budget or is in a cooldown is final for this call. Do not retry the same call in a loop; continue with other work or report what is blocked.
- Tools that change something outside (publishing, sending, spending, editing live content) may need a change proposal id; pass it in `teambotChangeProposalId` when the tool asks for it.
- When `teambot_tool_search` is offered, more tools exist than are listed. Search for a capability first, then call the tool you found with `teambot_tool_call`.
- Doing nothing is a valid outcome. Only call tools that move the task forward.
