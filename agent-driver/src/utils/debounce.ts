/** Coalesce updates at the trailing edge, optionally bounded by the first update's deadline. */
export function debounce<T extends (...args: any[]) => void>(fn: T, delayMs: number, maxWaitMs?: number) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let deadline: number | undefined;
    const cancel = () => {
        clearTimeout(timer);
        timer = undefined;
        deadline = undefined;
    };
    return Object.assign((...args: Parameters<T>) => {
        if (maxWaitMs !== undefined) deadline ??= performance.now() + maxWaitMs;
        clearTimeout(timer);
        const delay = deadline === undefined ? delayMs : Math.min(delayMs, Math.max(0, deadline - performance.now()));
        timer = setTimeout(() => { cancel(); fn(...args); }, delay);
    }, { cancel, armed: () => timer !== undefined });
}
