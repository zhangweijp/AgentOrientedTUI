/** Format values for Desktop presentation. */
export function formatTimestamp(timestamp: number): string {
    const date = new Date(timestamp);
    return date.toISOString().replace('T', ' ').slice(0, 19);
}
