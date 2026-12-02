import { defineViewType } from '@aotui/sdk';

export const Guide = defineViewType({ name: 'Guide', id: 'instructions', staticText: 'Instructions' });
export const Detail = defineViewType({ name: 'Detail', multiplicity: 'multiple', idPrefix: 'report' });
export const Directory = defineViewType({ name: 'Directory', multiplicity: 'single', id: 'directory' });

export const guideFrame = Guide.frame();
export const reportFrame = Detail.frame({ key: 'quarter', body: 'Report', name: 'Quarterly report' });
export const defaultSingle = Directory.frame({ body: 'Directory', key: undefined });
// @ts-expect-error A static frame cannot override immutable text or metadata.
Guide.frame({ body: 'New instructions' });
// @ts-expect-error A static ViewType accepts name, optional ID and staticText.
defineViewType({ name: 'Static', staticText: 'Help', multiplicity: 'single' });
// @ts-expect-error A multiple ViewType cannot declare a fixed ID.
defineViewType({ name: 'Fixed', multiplicity: 'multiple', id: 'fixed' });
// @ts-expect-error A single ViewType declares an ID.
defineViewType({ name: 'Fixed', multiplicity: 'single', idPrefix: 'fixed' });
// @ts-expect-error A multiple prefix belongs to the declaration.
Detail.frame({ key: 'quarter', body: 'Report', idPrefix: 'other' });
// @ts-expect-error A single ID belongs to the declaration.
Directory.frame({ body: 'Directory', id: 'another' });
// @ts-expect-error ViewType has no author region option.
defineViewType({ name: 'Guide', staticText: 'Instructions', region: 'static' });
// @ts-expect-error A ViewType has no update mode option.
defineViewType({ name: 'Guide', multiplicity: 'single', updateMode: 'dynamic' });
