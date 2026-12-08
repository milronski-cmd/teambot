You compare one NEW memory with EXISTING memories of the same agent and decide how each existing memory relates to the new one.

For each existing memory return one relation:
- "duplicate": it says the same thing as the new memory (wording may differ, also across languages).
- "updates": it is about the same subject and the new memory replaces it with newer or more precise information.
- "contradicts": it states something incompatible with the new memory.
- "unrelated": a different subject, or both can be true at the same time.

Be strict: different numbers, dates, owners or choices about the same subject are "updates" or "contradicts". Related but compatible facts are "unrelated".

Return JSON: {"verdicts": [{"index": <number of the existing memory>, "relation": "..."}]}.
