# Engine tools
Descriptions of the tools the engine offers. Each "## <tool id>" section is the tool description; lines of the form "- `param`: text" describe its parameters.

## skill_load
Load the full instructions of a skill so you can follow them. Use it when a listed skill fits the work, before you start that part of the work.

- `skillId`: Id of the skill, as listed under "Skills you can load".

## skill_feedback
Rate a skill you loaded in this run: did it work, not work, is it outdated, or bad? Give the concrete reason. Only skills loaded in this run can be rated.

- `skillId`: Id of the skill you loaded.
- `verdict`: One of: worked, did-not-work, outdated, bad.
- `reason`: What happened, concretely (at least a few words).

## memory_search
Search your memory (facts, lessons, earlier episodes, knowledge) before you ask the user something you may already know.

- `query`: What you are looking for, in a few keywords or a short sentence.
- `kinds`: Optional. Limit to kinds: profile, core, entity, fact, episode, lesson, knowledge.
- `limit`: Optional. Maximum number of results (default 8).

## memory_write
Store something worth remembering later: a stable fact, a lesson learned, a preference. Not a log of what you did. Write one clear statement per call.

- `content`: The fact or lesson, as one clear statement.
- `kind`: One of: fact, entity, episode, lesson, knowledge, core, profile.
- `title`: Optional short title.
- `scope`: Optional. private (default, only you), team, or global.
- `tags`: Optional list of tags.
- `confidence`: Optional, 0 to 1: how sure you are.

## task_report
Report the result of your task. Call it once, at the end. The outcome is one of: succeeded, nothing-needed, partially, failed, needs-decision. "nothing-needed" is a good outcome when the evidence shows nothing should change; it requires evidence.

- `outcome`: succeeded, nothing-needed, partially, failed or needs-decision.
- `summary`: Short summary of the result for the user.
- `evidence`: List of evidence items: {claim, value?, source, sourceKind?, trust?}. source is a URL, file, tool name or other reference; sourceKind is one of user, agent, tool, web, api, document; trust is one of official, community, unverified, own-result.
- `followUps`: Optional list of follow-ups: {title, at?} where at is an ISO date, e.g. when to measure an effect.

## ask_user
Ask the user a question when you cannot continue without their decision or information. Ask one clear question; offer options when that helps.

- `question`: The question, short and clear.
- `options`: Optional list of answer options.

## delegate
Hand a piece of work to a colleague agent. Describe the goal and when it is done; the colleague reports back with evidence.

- `to`: Id or slug of the colleague.
- `title`: Short title of the work.
- `goal`: What has to be achieved, with the context the colleague needs.
- `doneWhen`: Optional list of conditions for "done".
- `type`: Optional task type, e.g. seo-audit.
- `priority`: Optional: low, normal, high or important.
- `wait`: Optional. true = wait for the result (default), false = hand over and continue.

## change_propose
Record a proposed change to the outside world (website, ads, prices, settings, code) before you make it. Without evidence, during a cooldown, or when doing nothing is better, the proposal is rejected. On acceptance you get an id: pass it as changeProposalId to the tool that makes the change.

- `resource`: Stable key of the thing you change, e.g. site:example.com/page:/prices.
- `kind`: One of: page-content, page-meta, site-structure, ads, pricing, email-campaign, settings, code, other.
- `problem`: What is wrong, concretely.
- `evidence`: List of evidence items: {claim, value?, source, sourceKind?, trust?}.
- `expectedEffect`: What you expect the change to do.
- `metric`: How the effect is measured, e.g. gsc:ctr page=/prices 28d.
- `measureAfterDays`: After how many days to measure.
- `rollbackPlan`: How to undo the change.

## tool_search
Find tools that are not offered directly. Search with keywords for the service, action and object (e.g. "search console clicks", "send email"), never with a question.

- `queries`: One query per capability you need; each a few keywords.
- `limit`: Optional. Maximum matches per query (default 5).

## tool_describe
Get the full parameters of tools found with tool_search. Needed before tool_call when you do not know a tool's parameters. Ask for all the tools you need in one call.

- `names`: Exact tool ids as returned by tool_search.

## tool_call
Run tools found with tool_search. Each call is {name, arguments}; independent calls can go in one batch and their results come back in order. Policies and approvals apply as usual.

- `calls`: List of {name, arguments}; at most 10.

## changeProposalId-field
Id of the accepted change proposal (from change_propose) that this change carries out. Required.
