export const rootBody = `# Planning App - Application Instruction

## What it is

Organize work into Plans, Phases and Tasks, and track their progress.

## How to use

- PlanList shows unfinished plans and the active plan. Create or open a plan to work on its details. Only one plan is open at a time.
- PlanDetail shows the active plan's phases and tasks. Manage those objects here, and use the host's page close action to close PlanDetail when finished.
- For inline tasks, use objects such as tasks: [{"title": "Review the design"}].
- For existing objects, pass the linked summary's \`id\` as \`plan_id\`, \`phase_id\`, or \`task_id\`. Inspect a linked Ref or import the entire list into \`run_code\` and filter by title or description.
- For a link such as \`[Review](pending_tasks[0]:Task)\`, use the PlanDetail page's \`app_id\`, \`view_id\`, and the local path before \`:\` (without \`:Task\`) to form the ID address, for example \`planning_app.plan_detail.pending_tasks[0].id\`. In a Native \`complete_task\` call, put the address in \`args.task_id\` and set \`refSlots\` to \`["task_id"]\`. In \`run_code\`, import the list address in \`imports\`, then pass \`refs.planning_app.plan_detail.pending_tasks[0].id\` or a saved task.id directly in \`args.task_id\`.
- The app checks that the object belongs to this desktop. Phase and task operations also check the active plan.

## Views

Planning pages have one instance per type. Call their tools with the declared business parameters. Read the current page again after a change.
`;
