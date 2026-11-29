import { Check, Compile } from 'typebox/schema';

const schema = { type: 'string', minLength: 2 ** 30 };
if (Check(schema, '') || Compile(schema).Check('')) {
    throw new Error('Core requires the pinned TypeBox length fix. Run pnpm install in core before building and packing.');
}
