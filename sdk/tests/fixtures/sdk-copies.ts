import Type from 'typebox';
import { createApp, createView, defineViewType, formatRef, ref, refParam } from '@aotui/sdk';
import { defineViewType as defineInCopy, ref as copyRef } from '@aotui/sdk-copy';

function declareFile(define: typeof defineViewType, select: (value: string) => void, name = 'file') {
  return define({
    name, multiplicity: 'single', id: 'detail',
    tools: {
      choose: {
        description: 'Choose the value published by the file page.',
        inputSchema: Type.Object({ value: refParam('CopyValue', Type.String()) }, { additionalProperties: false }),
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
      const handle = createView(Page);
      const value = (mode === 'explicit' ? copyRef : ref)('value', String(launchConfig?.word), {
        scope: 'private', refType: 'CopyValue', schema: Type.String(),
      });
      function publish() {
        const result = commit(() => [handle.frame({ refs: [value],
          body: appId + ' ' + formatRef('Select', value) + '\n\nSelected ' + selected })]);
        if (!result.ok) throw Object.assign(new Error(result.issue.message), result.issue);
      }
      publish();
    },
  });
}
