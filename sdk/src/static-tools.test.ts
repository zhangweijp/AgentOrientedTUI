import { describe, it } from 'vitest';
import * as producer from '@aotui/core/producer';
import Type from 'typebox';
import * as tools from './index.js';
import { staticCases } from '../tests/fixtures/static-tool-cases.mjs';

describe('ViewType declarations', () => {
    for (const [name, check] of staticCases(tools, Type, producer)) it(name, check);
});
