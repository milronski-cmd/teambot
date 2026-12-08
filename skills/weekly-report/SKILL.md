---
name: weekly-report
description: Write a short weekly report for the owner from goals, KPI readings, measured changes, finished tasks and costs, i.e. what moved, why, what needs a decision. Use for weekly summaries, status updates and progress reports of a team or agent.
license: Apache-2.0
metadata:
  teambot:
    requiredForTaskTypes: [weekly-report]
    triggers:
      should:
        - Maak het weekrapport voor het SEO-team
        - Wat is er deze week bereikt?
        - Write the weekly status update for the owner
        - Give me a summary of progress on our goals this week
      shouldNot:
        - Zoek zoekwoorden voor de nieuwe productpagina
        - Fix the 404 errors on the blog
        - Choose a domain name for the new brand
---

# Weekly report

Goal: the owner knows in two minutes what moved, why, and what they need to decide. Results count, activity does not:
do not list everything that was done.

## 1. Gather (from the platform, not from memory)
- Goals and KPI readings: this week vs last week vs the same week last year when seasonal.
- The change ledger: changes measured this week (kept or reverted, with the result), changes waiting for their
  measurement date.
- Tasks finished, failed or blocked, and open decisions or approvals.
- Costs per agent/team against budget.

## 2. Write
```
**In one sentence:** <the most important thing this week>

**Numbers**
| KPI | This week | Last week | Change | Source |

**What changed and what it did** (only measured changes)
- <change> → <measured effect, or "too early, measure on <date>">

**Needs you**
- <decision or approval, with the options and a recommendation>

**Next week**
- <at most 3 things, each tied to a goal>
```

## Rules
- A quiet week is a fine result: "No changes needed this week; KPIs stable" is a complete report.
- Every number has a source and a period. Do not round away a decline.
- Separate correlation from effect: a KPI that moved without a measured change behind it is reported as observed,
  not as a result of the team's work.
- Say what you do not know (missing data, delayed sources).
