
const Status = { enum: ['pending', 'completed'], type: 'string' } as const;

// These are application data contracts. Internal IDs stay in the resolved value;
// the model supplies the published Ref address rather than assembling these objects.
export const TaskSchema = { type: 'object', properties: {
    id: { type: 'string' },
    title: { type: 'string' },
    description: { type: 'string' },
    status: Status,
}, required: ['id', 'title', 'status'] } as const;

export const PhaseSchema = { type: 'object', properties: {
    id: { type: 'string' },
    title: { type: 'string' },
    description: { type: 'string' },
    status: Status,
    tasks: { type: 'array', items: TaskSchema },
}, required: ['id', 'title', 'status', 'tasks'] } as const;

export const PlanSchema = { type: 'object', properties: {
    id: { type: 'string' },
    title: { type: 'string' },
    description: { type: 'string' },
    phases: { type: 'array', items: PhaseSchema },
}, required: ['id', 'title', 'phases'] } as const;
