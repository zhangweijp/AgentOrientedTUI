export type FileText = Readonly<{ text: string; version: string }>;

export function fileIO(folder: string): {
    list(): string[];
    read(name: string): FileText | undefined;
    write(name: string, expectedVersion: string, text: string):
        { file: FileText; journalWritten: boolean } | 'changed' | 'encoding' | 'shared' | undefined;
};
