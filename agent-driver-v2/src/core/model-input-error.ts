export class ModelInputError extends Error {
    constructor(
        readonly code: 'MODEL_INPUT_BUDGET_EXCEEDED' | 'MODEL_INPUT_LIMITS_UNAVAILABLE' | 'MODEL_INPUT_UNMEASURABLE',
        message: string,
        readonly details?: Readonly<Record<string, number | string>>,
    ) {
        super(message);
    }
}
