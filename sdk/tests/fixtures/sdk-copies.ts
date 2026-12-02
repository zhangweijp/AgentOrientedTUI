import { createApp, defineViewType, refParam } from '@aotui/sdk';
import { defineViewType as defineInCopy, type FrameRef as CopiedFrameRef } from '@aotui/sdk-copy';

const valueOptions = { scope: 'private', refType: 'CopyValue', schema: { type: 'string' } as const } as const;

function selectLink(ref: CopiedFrameRef, word: string) {
  return ref('value', word, valueOptions).link('Select');
}

function declareFile(define: typeof defineViewType, select: (value: string) => void, name = 'file') {
  return define({
    name, multiplicity: 'single', id: 'detail',
    tools: {
      choose: {
        description: 'Choose the value published by the file page.',
        inputSchema: { type: 'object', properties: { value: refParam('CopyValue', { type: 'string' }) }, required: ['value'], additionalProperties: false } as const,
        execute({ input }) {
          select(input.value);
          return { success: true };
        },
      },
    },
  });
}

export function copyApp(mode: 'local' | 'direct' | 'explicit' | 'same-name' | 'other-name') {
  return createApp({
    app_name: 'copy_views',
    initialize({ appId, launchConfig, defineViewTypes, publish: commit }) {
      let selected = 'none';
      const select = (next: string) => { selected = next; publish(); };
      const Registered = declareFile(mode === 'direct' ? defineInCopy : defineViewType, select);
      const Page = mode === 'same-name' || mode === 'other-name'
        ? declareFile(defineInCopy, select, mode === 'other-name' ? 'other' : 'file') : Registered;
      defineViewTypes([Registered]);
      const word = String(launchConfig?.word);
      function publish() {
        const result = commit(() => [Page.frame(({ ref }) => {
          const link = mode === 'explicit' ? selectLink(ref, word) : ref('value', word, valueOptions).link('Select');
          return { body: appId + ' ' + link + '\n\nSelected ' + selected };
        })]);
        if (!result.ok) throw Object.assign(new Error(result.issue.message), result.issue);
      }
      publish();
    },
  });
}
