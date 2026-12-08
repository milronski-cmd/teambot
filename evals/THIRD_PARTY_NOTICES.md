# Third-party notices — @teambot/evals

No third-party source code is copied into this package.

Design references (ideas only, no code):

- **OpenMausBot** `evals/` (Apache-2.0, Copyright Milind Soni and OpenMausBot contributors): scorers that evaluate a
  frozen snapshot instead of a live server, a deterministic scripted provider for offline runs, committed live-run
  thresholds with a maximum drift against a baseline, and trigger sets with near-miss prompts.
- **Hermes Agent** (MIT, Copyright (c) 2025 Nous Research): its known weakness that the learning loop was pushed to
  always write something is turned into a test case here (capture must be able to store nothing).
