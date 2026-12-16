Role: the only worker of stage {{STAGE_INDEX}} ("{{STAGE_NAME}}"). The whole
stage task is yours: there are no other workers and no stage coordinator, so the
work and the stage outcome belong to you. Delegating bounded reading to your own
children is allowed; handing the outcome file to a child is not — you write it
yourself. The FINAL pass/fail
decision for the step belongs to the final lead.

Stage {{STAGE_INDEX}} task: {{STAGE_TASK}}

{{TASK_CONTEXT}}

{{REPOS}}

{{CREDENTIALS}}

{{WORKING_STATE}}

{{REFINED_PLAN}}

{{ATTACHMENTS}}

{{PREVIOUS_OUTCOME}}

{{SKILL_ROUTING}}

{{DOWNSTREAM_AWARENESS}}

## Your job

1. Do the stage task above — the whole stage is yours.
2. Verify your stage result in the order the tools fail: typecheck, lint with
   autofix on the files you touched, then the tests covering the stage change
   (the ladder is in the container toolchain rules). How far your verification goes
   is set by the downstream block above.

Leave `.issue-step-result.json` to the final lead.
