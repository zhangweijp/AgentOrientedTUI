import type { Phase, Plan, TaskItem } from '../types.js';

const Status = { enum: ['pending', 'completed'], type: 'string' } as const;

export const PlanSchema = { title: 'Plan', type: 'object', properties: {
    id: { type: 'string' },
    title: { type: 'string' },
    description: { type: 'string' },
}, required: ['id', 'title', 'description'], additionalProperties: false } as const;

export const ProgressSchema = { type: 'object', properties: {
    ...PlanSchema.properties,
    status: Status,
}, required: [...PlanSchema.required, 'status'], additionalProperties: false } as const;

export const PhaseSchema = { ...ProgressSchema, title: 'Phase' } as const;

export const TaskSchema = { ...ProgressSchema, title: 'Task' } as const;

export function planSummary({ id, title, description }: Plan) {
    return { id, title, description: description ?? '' };
}

export function progressSummary({ id, title, description, status }: Phase | TaskItem) {
    return { id, title, description: description ?? '', status };
}
