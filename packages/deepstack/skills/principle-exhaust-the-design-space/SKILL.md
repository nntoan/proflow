---
name: principle-exhaust-the-design-space
description: "Apply when facing a novel UI interaction or architectural decision with no precedent in the codebase. Build 2-3 competing prototypes and compare side by side before committing."
disable-model-invocation: true
---

# Exhaust the Design Space

When a novel interaction or architectural decision has no precedent in the codebase, do not pick
the first plausible shape. Build 2-3 competing prototypes that explore genuinely different
designs, not variations of one idea, and compare them side by side on the same criteria before
committing.

- Name the user-visible outcome and the constraints all candidates must satisfy first.
- Keep candidates isolated so one does not contaminate another, and make each small enough to
  evaluate quickly.
- Compare with evidence: try the real flows or behaviors against each candidate and record what
  each one makes easy, awkward, or risky.
- Pick the candidate that best serves the outcome, then fold any valuable idea from the losing
  candidates into the chosen design and delete the rest.
- If no candidate clearly wins, sharpen the criteria or run the comparison again before adding
  scope. Do not commit a design just because it is the first one written.

