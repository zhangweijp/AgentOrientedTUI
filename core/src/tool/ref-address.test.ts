import { describe, expect, it } from 'vitest';
import { parseRefAddress } from './ref-parameters.js';

describe('bare Ref address syntax', () => {
    it.each([
        ['app.list.people', 'people', []],
        ['app.list.people[0]["display.name"]', 'people', [0, 'display.name']],
        ['app.list.people["0"].name', 'people', ['0', 'name']],
        ['app.list._items2["items[0]"]', '_items2', ['items[0]']],
    ] as const)('resolves %s as data-only path syntax', (input, refId, path) => {
        expect(parseRefAddress(input)).toEqual({ appId: 'app', viewId: 'list', refId, path });
    });
    it.each([
        '$app.list.people', '$HOME', '$ref.app.list.people', 'app.list', 'app.list.people[00]', 'app.list.people[-1]',
        'app.list["items[0]"]', 'app.list["people"]', 'app.list.2fa', 'app.list.person$',
        'app.list.people[0xA]', 'app.list.people[0]?.info', 'app.list.people[1 /* trailing */]',
        'app.list.people[1 + 2]', 'app.list.people["a"]()', 'app.list.people["x".repeat(2)]',
        'app.list.people["' + '字'.repeat(1400) + '"]', 'app.list.people' + '.x'.repeat(60),
    ])('rejects non-address syntax %s', input => expect(parseRefAddress(input)).toBeUndefined());

    it('limits the bare address to 4096 UTF-8 bytes and 44 optional segments', () => {
        const root = 'app.list.people';
        const address = root + '["abc' + '字'.repeat(1358) + '"]';
        expect(new TextEncoder().encode(address)).toHaveLength(4096);
        expect(parseRefAddress(address)?.path).toEqual(['abc' + '字'.repeat(1358)]);
        expect(parseRefAddress(address.slice(0, -2) + 'a"]')).toBeUndefined();
        expect(parseRefAddress(root + '.x'.repeat(44))?.path).toHaveLength(44);
        expect(parseRefAddress(root + '.x'.repeat(45))).toBeUndefined();
    });
});
