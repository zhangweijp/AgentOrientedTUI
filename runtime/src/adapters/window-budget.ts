export interface WindowRequestCost {
    readonly estimated: number;
    readonly inputLimit: number;
}

export interface WindowPresentation {
    readonly hints: ReadonlySet<string>;
    readonly managementOnly: boolean;
}

/** Try shorter presentations of the same captured request. The caller supplies final input costs. */
export async function fitWindowPresentation<T extends { readonly measurement: WindowRequestCost }>(
    full: T,
    candidates: readonly string[],
    measure: (presentation: WindowPresentation) => Promise<T>,
): Promise<T> {
    const fits = ({ measurement }: T) => measurement.estimated <= measurement.inputLimit;
    if (fits(full)) return full;

    if (candidates.length) {
        let hints = new Set(candidates);
        let best = await measure({ hints, managementOnly: false });
        if (fits(best)) {
            for (const id of candidates) {
                const trial = new Set(hints);
                trial.delete(id);
                const result = await measure({ hints: trial, managementOnly: false });
                if (fits(result)) { hints = trial; best = result; }
            }
            return best;
        }
    }
    return measure({ hints: new Set(), managementOnly: true });
}
