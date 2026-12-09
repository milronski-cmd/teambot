# Engine tools
Descriptions of the tools the engine offers. Each "## <tool id>" section is the tool description; lines of the form "- `param`: text" describe its parameters.

## task_report
End your turn with the result of your task. Call it once, at the end; nothing else runs after it.
The outcome is one of: succeeded, nothing-needed, partially, failed, needs-decision, delegate, stuck.
- "nothing-needed" is a good outcome when the evidence shows nothing should change; it requires evidence.
- "delegate" hands parts of the work to colleagues: list one subtask per colleague. You run again with their results to combine them.
- "stuck" means you tried and cannot get further on your own; say what you tried in the summary.

- `outcome`: succeeded, nothing-needed, partially, failed, needs-decision, delegate or stuck.
- `summary`: Short summary of the result for the user.
- `evidence`: List of evidence items {claim, value?, source, sourceKind?, trust?}. source is the callId of the tool call that produced the data (preferred), a URL, or another reference such as a file; the form {kind, ref, title?, url?} that change_propose and council_deliberate take works too. sourceKind is optional: tool, web, document, user or agent. trust is one of official, community, unverified, own-result.
- `findings`: Optional list of short findings (what you learned).
- `plan`: Optional list of next steps, in order.
- `subtasks`: Only with outcome "delegate": list of {agent, title, goal, context?, type?, doneWhen?, requiredEvidence?, claims?}. agent is the id or slug of the colleague; claims are keys of things the subtask will change.
- `followUps`: Optional list of follow-ups: {title, at?} where at is an ISO date, e.g. a later check. A change from change_propose needs none: the change ledger measures it at its measurement date.

## ask_user
Ask the user a question when you cannot continue without their decision or information. Your turn ends with the question; you continue when they answer. Ask one clear question; offer options when that helps.

- `question`: The question, short and clear.
- `options`: Optional list of answer options.

## tool_search
Find tools that are not offered directly. Search with keywords for the service, action and object (e.g. "search console clicks", "send email"), never with a question.

- `queries`: One query per capability you need; each a few keywords.
- `limit`: Optional. Maximum matches per query (default 5).

## tool_describe
Get the full parameters of tools found with tool_search. Needed before tool_call when you do not know a tool's parameters. Ask for all the tools you need in one call.

- `names`: Exact tool ids as returned by tool_search.

## tool_call
Run tools found with tool_search. Each call is {name, arguments}; independent calls can go in one batch and their results come back in order, each with its callId. Policies and approvals apply as usual.

- `calls`: List of {name, arguments}; at most 10.

## changeProposalId-field
Id of the accepted change proposal (from change_propose) that this change carries out. Required.
