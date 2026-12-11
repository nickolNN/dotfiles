## The narrative — what JSON cannot carry

`iterations/<n>/.<step>.md` holds the reasoning, not a second copy of the JSON:
the walk that led to the verdict, the options you rejected and why, what stayed
unclear, and what the next agent must not redo. `scenarios`, `findings` and
`decisions` stay in the JSON; restating them here is a copy that drifts.

Every measurement you report, in either file, carries its provenance — the next
step decides from it whether to trust you or measure again:

- **how** it was measured: the command, the tool, the assertion;
- **against what**: the real system or a mock/fixture, named;
- **on which artifact**: the commit, build hash or file the number describes.

A number without those three is not evidence. It is a claim the next agent has to
re-derive, and the time that costs is yours.
