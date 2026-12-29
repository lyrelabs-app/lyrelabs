// tests/contracts/ui/ui-action-conventions.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import {
    humanizeIdentifier,
    latestPickerNodes,
    pickerNodePresentation,
    summarizePorts,
} from '../../../app/src/flows/presentation.js';
import {
    orderedHeaderActions,
    partitionHeaderActions,
} from '../../../app/src/services/action-conventions.js';

test('all installed Flow definitions have meaningful bounded port summaries', () => {
    const registry = createNodeRegistry();
    const names = (type) => registry.data.get(type).name;
    for (const node of registry.list()) {
        const view = pickerNodePresentation(node, names);
        assert(view.name && view.category, node.id);
        assert(!/^(?:Source node|Uses .+)\. Produces/.test(view.description), node.id);
        assert(view.description, `Missing description: ${node.id}@${node.version}`);
        assert.equal(view.input.short.split(' · ').length <= 3, true, node.id);
        assert.equal(view.output.short.split(' · ').length <= 3, true, node.id);
        assert(view.portDetails.includes('Inputs:') && view.portDetails.includes('Outputs:'));
    }
    const sequence = registry.get('environment.sequence', 1);
    const view = pickerNodePresentation(sequence, names);
    assert.equal(view.input.short, 'Environment effect ×16');
    assert(view.input.full.includes('15 optional') || view.input.full.includes('16 optional'));
    assert.equal(view.output.short, 'Environment effect');
    const picked = latestPickerNodes(registry.list());
    assert.equal(picked.filter((n) => n.id === 'flow.routine').length, 2);
    for (const n of picked.filter((n) => n.id !== 'flow.routine'))
        assert(!registry.list().some((o) => o.id === n.id && o.version > n.version));
});
test('mixed headers group roles in DOM order and reserve the primary command', () => {
    const items = [
        { id: 'full', role: 'utility' },
        { id: 'open', role: 'command' },
        { id: 'more', role: 'overflow' },
        { id: 'mode', role: 'selector' },
        { id: 'save', role: 'primary' },
        { id: 'import', role: 'command' },
    ];
    const sorted = orderedHeaderActions(items, (n) => n.role);
    assert.deepEqual(
        sorted.map((n) => n.id),
        ['mode', 'open', 'import', 'save', 'full', 'more'],
    );
    const widths = [80, 70, 70, 60, 28, 28];
    const result = partitionHeaderActions(sorted, widths, 130, 28, 4, (n) => n.role);
    assert.deepEqual(
        result.visible.map((n) => n.id),
        ['save', 'full'],
    );
    assert.equal(result.visible.length + result.overflow.length, items.length);
    assert(
        !partitionHeaderActions(sorted, widths, 210, 28, 4, (n) => n.role).visible.some(
            (n) => n.role === 'overflow',
        ),
    );
    assert.equal(
        partitionHeaderActions(sorted, widths, 25, 28, 4, (n) => n.role).visible.length,
        0,
    );
    assert.equal(
        partitionHeaderActions(sorted, widths, 500, 28, 4, (n) => n.role).visible.length,
        items.length,
    );
});
test('port summary preserves type counts, optionality and user-facing casing', () => {
    assert.equal(humanizeIdentifier('record-interval-ms'), 'Record interval ms');
    assert.equal(humanizeIdentifier('fftSize'), 'FFT size');
    assert.equal(
        summarizePorts(
            [
                { id: 'x', type: 'A' },
                { id: 'y', type: 'A', optional: true },
            ],
            String,
        ).full,
        'A ×2 (1 optional)',
    );
    assert.equal(summarizePorts([], String).short, '');
});

test('fixed secondary actions and responsive overflow share one partition without duplicate actions', () => {
    const items = [
        { id: 'open', role: 'command' },
        { id: 'datasets', role: 'command' },
        { id: 'save', role: 'primary' },
        { id: 'full', role: 'utility' },
        { id: 'download', role: 'command', secondary: true },
        { id: 'close', role: 'close', secondary: true },
    ];
    const widths = [90, 110, 150, 28, 110, 80];
    for (const width of [25, 100, 220, 400, 900]) {
        const result = partitionHeaderActions(
            items,
            widths,
            width,
            28,
            4,
            (n) => n.role,
            (n) => !!n.secondary,
        );
        assert.equal(
            new Set([...result.visible, ...result.overflow].map((n) => n.id)).size,
            items.length,
        );
        assert.equal(result.visible.length + result.overflow.length, items.length);
        assert(!result.visible.some((n) => n.secondary));
        assert.deepEqual(
            result.overflow.filter((n) => n.secondary).map((n) => n.id),
            ['download', 'close'],
        );
    }
    assert.deepEqual(
        partitionHeaderActions(
            items,
            widths,
            900,
            28,
            4,
            (n) => n.role,
            (n) => !!n.secondary,
        ).visible.map((n) => n.id),
        ['open', 'datasets', 'save', 'full'],
    );
});
