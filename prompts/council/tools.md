# Council tools

Descriptions of the council's agent tools. Each "## <tool id>" section holds the description the model sees, then
one line per input field ("- `field`: text"; "evidence.claim" is a field of each evidence item).

## change_propose
Record a change to the outside world (website, page text or metadata, site structure, ads, prices, email campaign, settings, code) before you make it. The ledger rejects it without evidence from a data source, during the cooldown for the same kind of change on the same resource (unless a tool call brings new data), or when doing nothing is better; a rejection is a valid result, not an error. When the status is "proposed", pass changeProposalId to the tool that makes the change. After the measurement date the change is measured and kept or rolled back.

- `resource`: Stable key of the thing you change, e.g. site:example.com/page:/prices or gbp:listing-123.
- `kind`: One of page-content, page-meta, site-structure, ads, pricing, email-campaign, settings, code, other.
- `problem`: What is wrong now, concretely, with the numbers (at least 10 characters).
- `evidence`: The data that shows the problem. Each item needs a source; data from one of your tool calls references that call.
- `evidence.claim`: What the data says.
- `evidence.value`: The number or value, e.g. "1.2%" or 2400.
- `evidence.source`: Where it comes from.
- `evidence.source.kind`: tool (one of your tool calls), api, web, document, user, or agent (your own reasoning, which does not count as data).
- `evidence.source.ref`: For kind tool: the id of the tool call that returned the data. Without a valid call id the item counts as your own claim.
- `evidence.source.title`: Short name of the source, e.g. Google Search Console.
- `evidence.source.url`: Link to the source, when there is one.
- `evidence.trust`: official, community, unverified or own-result.
- `expectedEffect`: What the change should do to the metric (at least 5 characters).
- `metric`: How the effect is measured, in the KPI syntax, e.g. gsc:ctr page=/prices 28d.
- `metricDirection`: up when a higher value is better, down when a lower value is better (position, cost, bounce rate).
- `baseline`: The current value of the metric; without it the result can only be "inconclusive".
- `measureAfterDays`: After how many days the effect is measured.
- `rollbackPlan`: How to undo the change exactly.
- `decisionId`: The approved council decision this change carries out. Required for kinds that need a council decision (by default pricing and site-structure).

## change_evaluate
Report the measured value of a change you made, in the change-measure task the ledger created for it. The ledger compares it with the baseline, keeps the change or creates a rollback task, and stores the lesson. When you could not measure it, leave value out and explain why in the evidence.

- `changeId`: Id of the change (from the task).
- `value`: The measured value of the change's metric. Needs evidence from the tool call that measured it.
- `evidence`: The measurement. Reference the tool call that returned it.
- `evidence.claim`: What was measured.
- `evidence.value`: The measured number.
- `evidence.source`: Where it comes from.
- `evidence.source.kind`: tool (one of your tool calls), api, web, document, user, or agent.
- `evidence.source.ref`: For kind tool: the id of the tool call that returned the data.
- `evidence.source.title`: Short name of the source.
- `evidence.source.url`: Link to the source, when there is one.
- `evidence.trust`: official, community, unverified or own-result.

## council_deliberate
Put a decision that touches money, reputation, strategy or anything public before the decision council. Research first: without evidence from a data source the answer is "needs-data". A critic on another provider looks for the strongest counter-argument and checks whether doing nothing is better. The result says whether the council decided, whether the person has to approve it (status "proposed" with an approvalId: do not act on it until it is approved), or what data is missing. The advice may contradict the user when the data says so; say that plainly.

- `kind`: money, reputation, strategy, public, irreversible or other.
- `question`: The decision to make, as one question.
- `userIdea`: The user's own idea, if any. It must also be one of the options, marked isUserIdea.
- `recommendation`: Your advice in one or two sentences, with the key numbers.
- `recommendedOptionIndex`: Index (from 0) of the recommended option. Leave out when doing nothing is best.
- `options`: Every serious option, the user's idea included. Look for more than the obvious one.
- `options.title`: Short name of the option.
- `options.description`: What the option means in practice.
- `options.pros`: Advantages, backed by the evidence where possible.
- `options.cons`: Disadvantages and risks.
- `options.evidence`: Data for this option (same shape as evidence).
- `options.isUserIdea`: true for the option that is the user's own idea.
- `doNothing`: Doing nothing, considered explicitly.
- `doNothing.assessment`: What happens if nothing is done.
- `doNothing.isBest`: true when doing nothing is the best choice.
- `evidence`: The data behind the proposal. Each item needs a source; data from one of your tool calls references that call.
- `evidence.claim`: What the data says.
- `evidence.value`: The number or value, e.g. "2400/month".
- `evidence.source`: Where it comes from.
- `evidence.source.kind`: tool (one of your tool calls), api, web, document, user, or agent (your own reasoning, which does not count as data).
- `evidence.source.ref`: For kind tool: the id of the tool call that returned the data. Without a valid call id the item counts as your own claim.
- `evidence.source.title`: Short name of the source, e.g. DataForSEO.
- `evidence.source.url`: Link to the source, when there is one.
- `evidence.trust`: official, community, unverified or own-result.
- `assumptions`: What you assume without data.
- `confidence`: Your confidence in the recommendation, from 0 to 1.
- `dataGaps`: Data you could not get. "Too little data" is an honest answer.
