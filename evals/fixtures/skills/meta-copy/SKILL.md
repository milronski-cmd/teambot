---
name: meta-copy
description: "Write meta titles and meta descriptions (snippets) that raise click-through rate, based on Search Console queries."
metadata: {"teambot": {"version": "1.0.0", "requiresTools": ["gsc_query"], "triggers": {"should": ["Write new meta descriptions for the /kopen page.", "Kun je een betere meta-titel bedenken voor de homepage?"], "shouldNot": ["Plan een overleg met de boekhouder.", "Translate this contract into German."]}}}
---

# Meta copy

## Steps (in this order)
1. `gsc_query`: the top queries, CTR and position of the page.
2. Write the snippet around the top query; title up to 60 characters, description up to 155.

## Rules
- Do not rewrite a snippet whose CTR is above the expected CTR for its position: say that nothing is needed.
