// tests/unit/platform/project-catalogue.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { projectRows } from '../../../app/src/projects/catalogue.js';

const make = (id, fields = {}) => ({
    id,
    name: id,
    description: '',
    group: 'media',
    tags: [],
    type: 'media',
    docUrl: `yjs:${id}`,
    createdAt: 1,
    updatedAt: 2,
    ownerId: 'account',
    isFavorite: false,
    ...fields,
});
const stored = (project) => ({
    project,
    binding: { serviceId: 'garage', endpoint: '', fingerprint: 'example' },
    lastSync: 5,
});
const options = { filter: 'all', query: '', group: '', sort: 'recent' };

test('catalogue combines local and stored references by project ID', () => {
    const local = make('a', { name: 'Current name' });
    const remote = stored(make('a', { name: 'Old name' }));
    const onlyRemote = stored(make('b'));
    const result = projectRows([local], [remote, onlyRemote], options);
    assert.equal(result.length, 2);
    assert.deepEqual(
        result.find((row) => row.project.id === 'a'),
        { project: local, local: true, stored: remote },
    );
    assert.equal(result.find((row) => row.project.id === 'b').local, false);
});
test('catalogue filters stored, local and favorite projects without duplication', () => {
    const local = [make('a'), make('b', { isFavorite: true })];
    const remote = [stored(make('a')), stored(make('c', { isFavorite: true }))];
    const ids = (filter) =>
        projectRows(local, remote, { ...options, filter })
            .map((row) => row.project.id)
            .sort();
    assert.deepEqual(ids('all'), ['a', 'b', 'c']);
    assert.deepEqual(ids('local'), ['a', 'b']);
    assert.deepEqual(ids('stored'), ['a', 'c']);
    assert.deepEqual(ids('favorite'), ['b', 'c']);
});
test('catalogue searches tags and descriptions and respects group and sort', () => {
    const local = [
        make('a', { name: 'Zebra', tags: ['PILOT'], updatedAt: 4 }),
        make('b', { name: 'Alpha', description: 'pilot experiment', updatedAt: 3 }),
        make('c', { group: 'other', tags: ['pilot'] }),
    ];
    const ids = (sort) =>
        projectRows(local, [], { ...options, query: ' PILOT ', group: 'media', sort }).map(
            (row) => row.project.id,
        );
    assert.deepEqual(ids('recent'), ['a', 'b']);
    assert.deepEqual(ids('name'), ['b', 'a']);
});
