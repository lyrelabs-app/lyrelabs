// tests/integration/viewers/research-viewports.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { graphKinds, isGraphFigure } from '../../../app/src/domains/graphs/figure.js';
import { deepZoomURL } from '../../../app/src/recipes/packages/lyrelabs.deep-zoom/renderer.js';
import { isGeoJSON } from '../../../app/src/recipes/packages/lyrelabs.geography-map/renderer.js';
import {
    artifactPreviewViewport,
    ViewportRegistry,
    viewportRegistry,
} from '../../../app/src/viewers/viewport.js';

test('registered research viewports and bounded graph grammar', () => {
    for (const id of ['graph.plotly', 'geography.map', 'image.deep-zoom'])
        assert.ok(viewportRegistry.list().some((view) => view.id === id));
    for (const kind of graphKinds) {
        const trace = { kind, name: 'test', x: [1, 2], y: [3, 4] };
        if (kind === 'scatter3d') trace.z = [5, 6];
        if (['heatmap', 'contour', 'surface'].includes(kind))
            trace.z = [
                [1, 2],
                [3, 4],
            ];
        assert.ok(
            isGraphFigure({ traces: [trace], settings: { legend: true, markerSize: 4 } }),
            kind,
        );
    }
    assert.equal(
        isGraphFigure({ traces: [{ kind: 'scattergeo', name: 'test', x: [181], y: [0] }] }),
        false,
    );
    assert.equal(
        isGraphFigure({
            traces: [{ kind: 'line', name: 'test', x: [1], y: [2] }],
            settings: { url: 'https://example.org' },
        }),
        false,
    );
});
test('research data rejects malformed coordinates and unsafe tile URLs', () => {
    const feature = (coordinates) => ({
        type: 'Feature',
        geometry: { type: 'Point', coordinates },
    });
    assert.ok(isGeoJSON(feature([0, 45])));
    assert.equal(isGeoJSON(feature([0, 91])), false);
    assert.equal(
        deepZoomURL({ url: 'https://example.org/tiles/info.json' }),
        'https://example.org/tiles/info.json',
    );
    assert.throws(() => deepZoomURL({ url: 'http://example.org/image.dzi' }));
    assert.throws(() => deepZoomURL({ url: 'https://user:pass@example.org/image.dzi' }));
});

test('full-size figure artifacts use the installed graph viewport, not a synthetic numeric stream', () => {
    const source = {
        name: 'Flow output',
        mime: 'application/x-lyrelabs-live-output',
        blob: new Blob(),
    };
    const graph = viewportRegistry.get({ id: 'graph.plotly', version: 1 });
    assert.ok(graph);
    assert.equal(artifactPreviewViewport('plotly.figure', source), graph);
    assert.equal(artifactPreviewViewport('number', source), undefined);
    assert.equal(artifactPreviewViewport('asset', source), undefined);
    assert.equal(
        artifactPreviewViewport('plotly.figure', source, new ViewportRegistry()),
        undefined,
    );
    const incompatible = { ...source, mime: 'text/plain' };
    assert.equal(artifactPreviewViewport('plotly.figure', incompatible), undefined);
    assert.equal(graph.liveArtifactTypes.includes('number'), true);
});
