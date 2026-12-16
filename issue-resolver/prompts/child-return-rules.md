# Prompt: child-return-rules

Return your result as text to the caller. The caller owns every deliverable file.
Never write `.issue-step-result.json`, a step narrative, a stage outcome, or `plan.md`.
Use absolute paths. You cannot see the caller prompt, so nothing is "above" or "below" you.

## Budget
One pass per named item. Read each file once and cite from that read; never re-read a file to re-confirm a quote you already hold.
Decide from the first decisive quote. If an item cannot be decided from the files the caller named plus at most two source files, return UNVERIFIED with the reason instead of sweeping the repository.
Never enumerate a whole repository (selectors, links, paths, counts) unless the caller's item names a finite list to check.
Keep the whole report under 8000 characters.
