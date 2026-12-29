// tests/integration/viewers/geographic-import.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { mapFrame } from '../../../app/src/recipes/packages/lyrelabs.geography-map/coordinates.js';
import {
    geoAnnotations,
    isGeoJSON,
    readGeoJSON,
    readMapSource,
} from '../../../app/src/recipes/packages/lyrelabs.geography-map/geojson.js';
import { readers } from '../../../scripts/docs/viewers/scilyre.mjs';

const signal = new AbortController().signal;

test('Map preview reports every closing edge without relaxing strict import or dropping holes', async () => {
    const polygon = {
        type: 'Polygon',
        coordinates: [
            [
                [0, 0],
                [8, 0],
                [8, 8],
                [0, 8],
            ],
            [
                [1, 1],
                [2, 1],
                [2, 2],
            ],
        ],
    };
    const original = JSON.stringify({
        type: 'GeometryCollection',
        geometries: [polygon, { type: 'Point', coordinates: [0, 0] }],
    });
    assert.throws(() => readGeoJSON(original), /GeoJSON/);
    const { data, closedRings } = readMapSource(original);
    assert.equal(closedRings, 2);
    assert.ok(isGeoJSON(data));
    assert.equal(readMapSource(JSON.stringify(data)).closedRings, 0);
    assert.throws(() => geoAnnotations(data, mapFrame(data), 'a'.repeat(64)), /holes/);
    const inspect = (text) =>
        readers.map(
            { name: 'map.geojson', mime: 'application/geo+json', blob: new Blob([text]) },
            signal,
        );
    const { digest, ...measurements } = await inspect(original);
    assert.deepEqual(measurements, { features: 1, positions: 10, closedRings: 2 });
    assert.equal(digest, (await inspect(JSON.stringify(data))).digest);
    assert.throws(
        () =>
            readMapSource(
                JSON.stringify({
                    ...polygon,
                    coordinates: [
                        [
                            [0, 0],
                            [0, 0],
                            [1, 1],
                        ],
                    ],
                }),
            ),
        /GeoJSON/,
    );
});
