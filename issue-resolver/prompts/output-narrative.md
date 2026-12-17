## The narrative — what JSON cannot carry

`iterations/<n>/.<step>.md` holds the load-bearing reasoning, not a second
copy of the JSON: the choice that changed the approach, what stayed unclear,
and what the next agent must not redo. Skip the full walk and the options that
did not matter. `scenarios`, `findings` and `decisions` stay in the JSON;
restating them here is a copy that drifts.

A measurement a downstream step may re-verify carries its provenance — the
next step decides from it whether to trust you or measure again:

- **how** it was measured: the command, the tool, the assertion;
- **against what**: the real system or a mock/fixture, named;
- **on which artifact**: the commit, build hash or file the number describes.

A number a downstream step may re-verify without those three is a claim it has
to re-derive, and the time that costs is yours. Numbers nobody will re-check
need no provenance ceremony — state them and move on.
