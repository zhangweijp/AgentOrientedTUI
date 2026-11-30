import { createView, defineViewType } from '@aotui/sdk';

const Guide = defineViewType({ name: 'Guide', id: 'instructions', staticText: 'Instructions' });
const Detail = defineViewType({ name: 'Detail', multiplicity: 'multiple' });
const Directory = defineViewType({ name: 'Directory', multiplicity: 'single', id: 'directory' });
const single: 'single' = Guide.multiplicity;
void single;

export const instructions = createView(Guide);
export const current = createView(Directory);
export const report = createView(Detail, { idPrefix: 'report' });
export const guideFrame = instructions.frame();
export const reportFrame = report.frame({ body: 'Report', name: 'Quarterly report' });
// @ts-expect-error A static frame cannot override its immutable text or metadata.
instructions.frame({ body: 'New instructions' });
// @ts-expect-error A static ViewType only accepts name, optional ID and staticText.
defineViewType({ name: 'Static', staticText: 'Help', multiplicity: 'single' });
// @ts-expect-error A multiple ViewType cannot declare a fixed ID.
defineViewType({ name: 'Fixed', multiplicity: 'multiple', id: 'fixed' });
// @ts-expect-error A multiple handle accepts a prefix.
createView(Detail, { id: 'report' });
// @ts-expect-error A single ID belongs to the descriptor.
createView(Directory, { id: 'another' });
// @ts-expect-error A single handle has no prefix.
createView(Guide, { idPrefix: 'instructions' });
// @ts-expect-error Views are updatable by default and have no author region option.
createView(Guide, { region: 'static' });
// @ts-expect-error There is no update mode option.
defineViewType({ name: 'Guide', multiplicity: 'single', updateMode: 'dynamic' });
