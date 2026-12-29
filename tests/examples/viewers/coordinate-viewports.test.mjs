// tests/examples/viewers/coordinate-viewports.test.mjs

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

import { stagePredictionBatch } from '../../../app/src/annotations/document.js';
import { hashBlob } from '../../../app/src/data/assets.js';
import {
    fitsCoordinateLabel,
    fitsDisplayPixel,
    fitsLevel,
} from '../../../app/src/domains/astronomy/display.js';
import { readFits, readFitsRaster } from '../../../app/src/domains/astronomy/fits.js';
import {
    bedAnnotations,
    sequenceCoordinateLabel,
    sequenceIndex,
} from '../../../app/src/domains/genomics/coordinates.js';
import { parseFasta, parseFastaPreview } from '../../../app/src/domains/genomics/fasta.js';
import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { runSessionFlow } from '../../../app/src/flows/session-context.js';
import { parseArchiveProject, readArchive } from '../../../app/src/projects/archive.js';
import { readLaboratoryArchive } from '../../../app/src/projects/laboratory-archive.js';
import { sourceInstanceKey } from '../../../app/src/session/source-collection.js';
import { routedPredictionLayers } from '../../../app/src/viewers/predictions.js';
import { projectedCamera } from '../../../app/src/viewers/renderers/projected-navigation.js';
import { viewportRegistry } from '../../../app/src/viewers/viewport.js';
import { projectAsset, projectDatasets } from '../../helpers/schema-fixtures.mjs';

const signal = () => new AbortController().signal;
function fixture() {
    const cards = {
        SIMPLE: 'T',
        BITPIX: 16,
        NAXIS: 2,
        NAXIS1: 2,
        NAXIS2: 2,
        BSCALE: 2,
        BZERO: 10,
        BLANK: -9,
        BUNIT: "'ADU'",
    };
    const header = (
        Object.entries(cards)
            .map(([k, v]) => `${k.padEnd(8)}= ${String(v).padStart(20)}`.padEnd(80))
            .join('') + 'END'.padEnd(80)
    ).padEnd(2880);
    const raw = new Uint8Array(2880),
        view = new DataView(raw.buffer);
    [1, 2, -9, 4].forEach((value, i) => {
        view.setInt16(i * 2, value);
    });
    return { name: 'tiny.fits', mime: 'application/fits', blob: new Blob([header, raw]) };
}
test('FITS retains scaled original pixels and display y is inverted without changing legacy preview', async () => {
    const source = fixture(),
        raster = await readFitsRaster(source, signal());
    assert.deepEqual(raster.summary, await readFits(source, signal()));
    assert.deepEqual(
        [raster.pixel(0, 0), raster.pixel(1, 0), raster.pixel(0, 1), raster.pixel(1, 1)],
        [12, 14, null, 18],
    );
    assert.deepEqual(fitsDisplayPixel(2, 2, 0.25, 0.25), [0, 1]);
    assert.equal(fitsCoordinateLabel(raster, 0.75, 0.25), 'FITS (2, 2) · 18.0000 ADU');
    assert.equal(fitsCoordinateLabel(raster, 0.25, 0.25), 'FITS (1, 2) · blank');
    assert.throws(() => raster.pixel(-1, 0), /outside/);
    for (const stretch of ['linear', 'sqrt', 'asinh']) {
        assert.equal(fitsLevel(0, 0, 10, stretch), 0);
        assert.equal(fitsLevel(10, 0, 10, stretch), 255);
        assert.ok(fitsLevel(1, 0, 10, stretch) < fitsLevel(8, 0, 10, stretch));
    }
});
test('projected navigation preserves source coordinates, anchor and clamped extents', () => {
    const camera = projectedCamera(0.01, 0.01);
    camera.zoom(0.5, 0.25, 0.75);
    assert.deepEqual(camera.bounds(), [0.125, 0.375, 0.5, 0.5]);
    camera.pan(-10, 10);
    assert.deepEqual(camera.bounds(), [0, 0.5, 0.5, 0.5]);
    camera.reset();
    assert.deepEqual(camera.bounds(), [0, 0, 1, 1]);
    const sequence = projectedCamera(0.001, 1, false);
    sequence.set(0.4, 0.3, 0.1, 0.2);
    assert.deepEqual(sequence.bounds(), [0.4, 0, 0.1, 1]);
});
test('BED intervals map exact boundaries and retain record identity; malformed intervals fail', () => {
    const index = sequenceIndex(parseFasta('>a\nACGT\n>b\nGGNNAC'));
    assert.equal(sequenceCoordinateLabel(index, 0.4), 'b:1 · G');
    assert.equal(sequenceCoordinateLabel(index, 1), 'b:6 · C');
    const hash = 'a'.repeat(64);
    const result = bedAnnotations('a\t1\t4\tRegion\t10\t-\nb\t0\t1', index, hash);
    assert.deepEqual(
        result.annotations.map((a) => a.geometry.points),
        [
            [
                [0.1, 0.15],
                [0.4, 0.85],
            ],
            [
                [0.4, 0.15],
                [0.5, 0.85],
            ],
        ],
    );
    assert.equal(result.annotations[0].label, 'Region · score 10 · strand -');
    assert.equal(result.annotations[1].entity, 'b');
    for (const text of [
        'z\t0\t1',
        'a\t1\t5',
        'a\t2\t2',
        'a\t-1\t2',
        'a\t0\t1\tname\t1001',
        'a\t0\t1\tname\t1\t?',
        'a\t0\t1\tname\t1\t+\t0',
    ])
        assert.throws(() => bedAnnotations(text, index, hash), /BED/);
});
test('both viewport recipes discover compatible sources while legacy data readers remain available', () => {
    const fits = viewportRegistry.get({ id: 'astronomy.fits-image', version: 1 });
    const genome = viewportRegistry.get({ id: 'genomics.sequence-browser', version: 1 });
    assert.ok(fits.supports(fixture()));
    assert.ok(genome.supports({ name: 'example.fa', mime: 'text/plain' }));
    assert.equal(genome.supports({ name: 'other.txt', mime: 'text/plain' }), false);
    assert.ok(fits.editsAnnotations && genome.editsAnnotations);
});
test('new project archives import, execute and route BED annotations to the original FASTA', async () => {
    const registry = createNodeRegistry();
    for (const id of ['fits-image-starter', 'genome-browser-starter']) {
        const files = await readArchive(
            new Blob([await readFile(`examples/projects/${id}/${id}.zip`)]),
        );
        const [project] = JSON.parse(await files.get('projects.json').text()).map(
            parseArchiveProject,
        );
        const lab = await readLaboratoryArchive(files, project.id);
        const base = `projects/${project.id}/lyrelabs/`;
        const [dataset] = await projectDatasets(files, base);
        const [asset] = dataset.records[0].assets,
            blob = projectAsset(files, base, asset.hash);
        assert.equal(await hashBlob(blob), asset.hash);
        const sample = { ...asset, blob };
        const run = await runSessionFlow(
            lab.workflow.flows[0],
            registry,
            { sample },
            new Map([
                [id === 'genome-browser-starter' ? 'sequence' : 'image', sourceInstanceKey(sample)],
            ]),
            signal(),
        );
        if (id === 'genome-browser-starter') {
            const routed = await routedPredictionLayers(run, registry, sample);
            assert.equal(routed.length, 1);
            assert.equal(stagePredictionBatch([], routed[0].layer.annotations).length, 37);
        }
    }
});

test('XDF example preserves published JPEG and uses explicit display-level FITS data', async () => {
    const files = await readArchive(
        new Blob([await readFile('examples/projects/fits-image-starter/fits-image-starter.zip')]),
    );
    const [project] = JSON.parse(await files.get('projects.json').text()).map(parseArchiveProject);
    const base = `projects/${project.id}/lyrelabs/`;
    const [dataset] = await projectDatasets(files, base);
    const [fits, jpeg] = dataset.records[0].assets;
    const original = await readFile('examples/sources/scientific/hubble_deep_field.jpg');
    assert.equal(jpeg.name, 'hubble_deep_field.jpg');
    assert.deepEqual(
        Buffer.from(await projectAsset(files, base, jpeg.hash).arrayBuffer()),
        original,
    );
    const blob = projectAsset(files, base, fits.hash);
    const raster = await readFitsRaster({ ...fits, blob }, signal());
    assert.equal(raster.summary.unit, 'display level');
    assert.equal(raster.summary.width, 1000);
    assert.equal(raster.summary.height, 872);
    assert.equal(raster.summary.validPixels, 872000);
    const { nativeFormats } = await import('../../../app/src/datasets/native-registry.js');
    const schema = {
        format: 'lyrelabs-native-dataset/1',
        id: 'xdf@1',
        config: dataset.config,
        adapter: 'image.fits',
        options: { path: fits.name, rows: 32 },
    };
    const source = nativeFormats.open(schema, {
        async read() {
            throw Error('Unexpected full read');
        },
        async open() {
            return {
                size: blob.size,
                async read(offset, length) {
                    return blob.slice(offset, offset + length);
                },
            };
        },
    });
    assert.equal(await source.count(), 28);
    const first = await source.openRecord('0');
    assert.equal(first.record.fields.values[0], raster.pixel(0, 0));
    assert.equal(first.record.fields.values.length, 32000);
});

test('FASTA previews retain alignment symbols and distinguish repeated identifiers by record order', () => {
    const text = '>a read 1\nxy-*\n>a read 2\nABC\n>b\nG.N';
    const records = parseFastaPreview(text);
    const index = sequenceIndex(records, true);
    assert.equal(index.sequence, 'XY-*ABCG.N');
    assert.equal(index.spans[0].record.description, 'a read 1');
    assert.equal(sequenceCoordinateLabel(index, 0.4), 'a [2]:1 · A');
    assert.ok(index.byId.has('b'));
    assert.throws(() => bedAnnotations('a\t0\t1', index, 'source'));
    assert.throws(() => sequenceIndex(records));
    assert.throws(() => parseFasta(text));
    assert.throws(() => parseFasta('>a\nAC\n>a\nGT'));
    assert.throws(() => parseFastaPreview('>a\nAB2'));
});
