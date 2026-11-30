import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const appName = 'delivered_files';
export const llmConfig = url => ({ provider: { id: 'delivery-fixture', baseURL: url }, model: 'delivery-fixture', apiKey: 'fixture-only',
    inputBudget: () => ({ contextWindow: 160_000, maxOutputTokens: 1_000 }) });

export async function setupFiles(folder) {
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'A.txt'), 'Original A');
    await writeFile(join(folder, 'B.txt'), 'Original B');
}
