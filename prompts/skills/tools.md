Descriptions of the skill tools that agents see. Each section below is one tool.

<!-- skill_load -->
Load a skill by id. Returns its instructions (Markdown) and the files it ships (references/, scripts/). Load a skill
before you follow it; loading is how the platform knows a skill was used. Required skills must be loaded before the task
can start.

<!-- skill_read -->
Read one file that a loaded skill lists, such as "references/checklist.md". Only read it when the skill's instructions
point you to it or the task needs that detail.

<!-- skill_feedback -->
Report how a skill worked in this run: "worked", "did-not-work", "outdated" or "bad", with a short concrete reason
(what was wrong or what was missing). Only report when you actually used the skill. Honest negative feedback is useful;
it is how bad skills get fixed or replaced.
