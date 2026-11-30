export const fileUnavailable = {
    success: false, error: { code: 'FILE_UNAVAILABLE', message: 'Choose an available UTF-8 regular file in the configured folder.' },
} as const;
export const fileChanged = {
    success: false, error: { code: 'FILE_CHANGED', message: 'The selected file has changed. Refresh the page before editing.' },
} as const;
export const fileReadOnly = {
    success: false, error: { code: 'FILE_READ_ONLY', message: 'The selected file is currently read-only.' },
} as const;
export const fileEncoding = {
    success: false, error: { code: 'FILE_TEXT_ENCODING', message: 'The replacement text must be valid Unicode.' },
} as const;
export const fileShared = {
    success: false, error: { code: 'FILE_SHARED', message: 'This file has multiple hard links and is available for reading only.' },
} as const;
export const textSchema = { type: 'string' } as const;
export const textInput = { type: 'object', properties: { text: textSchema }, required: ['text'] } as const;
