## Reusing an earlier step's evidence

Read the previous step's JSON and narrative before measuring anything yourself.
A fact is reusable when it carries all three provenance points above and its
artifact has not changed since. Reuse it and cite the step and iteration it came
from. Measure it yourself only when a provenance point is missing, the artifact
changed, or the fact contradicts what you see in the code.

This is not a licence to trust the code. `review` and `test` exist to verify the
change independently and are unaffected: they re-read and re-run by design. The
rule is about not re-deriving a measurement another step already proved and
documented.
