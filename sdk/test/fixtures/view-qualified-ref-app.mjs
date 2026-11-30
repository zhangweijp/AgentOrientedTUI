import { arrayRef, createApp, createView, defineViewType, formatRef, refParam } from '@aotui/sdk';

const Phase = {
    type: 'object', properties: { owner: { type: 'string' }, title: { type: 'string' } },
    required: ['owner', 'title'], additionalProperties: false,
};
const Phases = { type: 'array', items: Phase };
const input = (name, value) => ({ type: 'object', properties: { [name]: value }, required: [name], additionalProperties: false });

export default createApp({
    app_name: 'refviews',
    initialize(app) {
        let ownerB = 'B', open = true;
        const Plan = defineViewType({ multiplicity: 'multiple', name: 'Phases', tools: {
            read_item: {
                description: 'Read one phase.', inputSchema: input('phase', refParam('Phase', Phase)),
                execute: ({ input: { phase } }) => ({ success: true, data: { owner: phase.owner, readonly: Object.isFrozen(phase) } }),
            },
            read_list: {
                description: 'Read displayed phases.', inputSchema: input('phases', refParam('PhaseList', Phases)),
                execute: ({ input: { phases } }) => ({ success: true, data: {
                    owners: phases.map(phase => phase.owner), readonly: Object.isFrozen(phases) && phases.every(Object.isFrozen),
                } }),
            },
        } });
        const Guide = defineViewType({ multiplicity: 'single', name: 'Guide', id: 'root', tools: {
            update_b: { description: 'Update plan B.', execute() { ownerB = 'B updated'; return publish(); } },
            close_b: { description: 'Close plan B.', execute() { open = false; return publish(); } },
        } });
        app.defineViewTypes([Guide, Plan]);
        const guide = createView(Guide);
        function plan(name, readOwner) {
            const handle = createView(Plan, { idPrefix: name });
            return () => {
                const owner = readOwner();
                const title = 'Design ' + owner;
                const phases = arrayRef('completed_phases', [{ owner, title }], {
                    schema: Phases, scope: 'protected', refType: 'PhaseList', itemType: 'Phase',
                });
                return handle.frame({ name, body: formatRef('Completed phases', phases) + '\n' + formatRef(title, phases, 0), refs: [phases] });
            };
        }
        const a = plan('plan_a', () => 'A');
        const b = plan('plan_b', () => ownerB);
        function publish() {
            const result = app.publish(() => [
                guide.frame({ body: 'Select a Ref using its containing View id and local name.' }), a(), ...(open ? [b()] : []),
            ]);
            if (!result.ok) throw new Error(result.issue.message);
            return { success: true };
        }
        publish();
    },
});
