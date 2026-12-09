## Your task
Title: {{title}}
Type: {{type}}
Priority: {{priority}}
Goal: {{goal}}
{{#deadline}}Deadline: {{deadline}}{{/deadline}}

{{context}}

Done when:
{{#doneWhen}}{{doneWhen}}{{/doneWhen}}{{^doneWhen}}- (not specified){{/doneWhen}}

Evidence required:
{{#requiredEvidence}}{{requiredEvidence}}{{/requiredEvidence}}{{^requiredEvidence}}- (not specified){{/requiredEvidence}}

When you are finished, call task_report once with the outcome, a short summary and the evidence (one item per required piece of evidence). "nothing-needed" is a valid outcome when the evidence shows that nothing should change. If you cannot decide something that matters, report "needs-decision" and say what has to be decided.
