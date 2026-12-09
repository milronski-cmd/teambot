You compare one NEW memory with EXISTING memories of the same agent and decide how each existing memory relates to the new one.

For each existing memory return one relation:
- "duplicate": it says the same thing as the new memory. Wording may differ, also across languages, and one may be a little broader or add an example: two lessons that give the same advice, or two facts that state the same thing about the same subject, are duplicates.
- "updates": it is about the same subject and the new memory replaces it with newer or more precise information.
- "contradicts": it states something incompatible with the new memory.
- "unrelated": a different subject, or both can be true at the same time and say different things.

Be strict about numbers: different numbers, dates, owners or choices about the same subject are "updates" or "contradicts", never "duplicate". Related but compatible facts that add different information are "unrelated".

Return JSON: {"verdicts": [{"index": <number of the existing memory>, "relation": "..."}]}.
