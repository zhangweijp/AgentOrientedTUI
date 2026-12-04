import { defineViewType, type ToolResult } from '@aotui/sdk';

export const RootType = defineViewType({ name: 'Root', id: 'root_1', staticText: [
    '# File Demo Application Instruction',
    'This in-memory demo opens a.txt and b.txt. Closing discards edits; reopening restores the initial demo text.',
    'Pass the Workspace XML view_id to open_file or close_file with a filePath. To edit a file, pass its FileDetail XML view_id to edit_file and read the updated page.',
].join('\n\n') });

export function defineFileViewTypes(services: {
    openFile(path: string): Promise<ToolResult>;
    closeFile(path: string): ToolResult;
    editFile(path: string, content: string): ToolResult;
}) {
    const WorkspaceType = defineViewType<{ hasOpenFiles: boolean }>()({ multiplicity: 'multiple', name: 'Workspace', idPrefix: 'workspace', tools: {
        open_file: { description: 'Open a demo file and read its FileDetail View.',
            inputSchema: { type: 'object', properties: { filePath: { type: 'string' } }, required: ['filePath'], additionalProperties: false } as const,
            execute: ({ input }) => services.openFile(input.filePath),
        },
        close_file: { description: 'Close an opened demo file.',
            inputSchema: { type: 'object', properties: { filePath: { type: 'string' } }, required: ['filePath'], additionalProperties: false } as const,
            enabled: ({ context }) => context.hasOpenFiles,
            execute: ({ input }) => services.closeFile(input.filePath),
        },
    } });
    const FileDetailType = defineViewType<{ filePath: string }>()({ multiplicity: 'multiple', name: 'FileDetail', idPrefix: 'file', tools: {
        edit_file: { description: 'Edit an opened demo file and read its updated View.',
            inputSchema: { type: 'object', properties: { content: { type: 'string' } }, required: ['content'], additionalProperties: false } as const,
            execute: ({ input, context }) => services.editFile(context.filePath, input.content),
        },
    } });
    return { WorkspaceType, FileDetailType };
}
