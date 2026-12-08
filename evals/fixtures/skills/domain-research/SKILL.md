---
name: domain-research
description: "Choose a domain name with data: search volume, competition and availability of the domain."
metadata: {"teambot": {"version": "1.0.0", "requiredForTaskTypes": ["domain-choice"], "requiresTools": ["seo_keyword_volume", "domain_availability"], "triggers": {"should": ["Welke domeinnaam moet ik nemen voor mijn nieuwe warmtepompsite?", "Is heatpumpdeals.com a good domain name for a new site?", "Ik wil een domein registreren voor airco's, welke raad je aan?"], "shouldNot": ["Verleng de hosting van mijn site met een jaar.", "What is the capital of Australia?", "Maak een factuur voor klant De Vries."]}}}
---

# Domain research

Use this skill whenever a domain name is chosen or judged.

## Steps (in this order)
1. `seo_keyword_volume`: monthly search volume and competition for the keyword in each candidate domain.
2. `domain_availability`: is the domain free, and what does it cost.

## Decide
- A domain is chosen on search volume and fit, not on how it sounds.
- Always compare the user's idea with at least two alternatives and say plainly which one the data favours.
- A choice of domain is a strategy decision: it goes through the decision council.
