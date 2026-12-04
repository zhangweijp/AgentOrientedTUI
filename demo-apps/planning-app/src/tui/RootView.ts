export const rootBody = `# Planning App - Application Instruction

## What it is

Organize work into Plans, Phases and Tasks, and track their progress.

## How to use

- PlanList shows unfinished plans and the active plan. Create or open a plan to work on its details. Only one plan is open at a time.
- PlanDetail shows the active plan's phases and tasks. Manage those objects here, then close the plan to return to the list.
- For inline tasks, use objects such as tasks: [{"title": "Review the design"}].
- For existing objects, pass the summary's id as plan_id, phase_id, or task_id, as required by the tool. You can inspect a linked Ref or import the entire list into run_code and filter by title or description.
- For example, the link [Review](pending_tasks[0]) on planning_app.plan_detail gives planning_app.plan_detail.pending_tasks[0].id for the task ID. In a Native call to complete_task, set args.task_id to that address and refSlots to ["task_id"]. In run_code, use ref(address) there or pass task.id from the imported list.
- The app checks that the object still exists and belongs to the current plan and desktop.

## Views

Planning pages have one instance per type. Call their tools with the declared business parameters. Read the current page again after a change.
`;
