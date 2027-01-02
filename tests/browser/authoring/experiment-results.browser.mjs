// tests/browser/authoring/experiment-results.browser.mjs
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

import { runAction, waitFor } from '../../../scripts/capture/actions.mjs';
import { withCapturePage } from '../../../scripts/capture/browser.mjs';
import { setupWorkspace, withWorkspaceServer } from '../../../scripts/capture/workspace.mjs';

await withWorkspaceServer({ port: '8194' }, async (url) => {
    await withCapturePage(async (page) => {
        const click = (target) => runAction(page, { op: 'click', target });
        let requests = 0;
        await page.command('Fetch.enable', {
            patterns: [{ urlPattern: '*/psychopy-stroop-data-starter.zip' }],
        });
        const off = page.on(({ method, params }) => {
            if (method !== 'Fetch.requestPaused') return;
            const { requestId } = params;
            if (++requests === 1)
                void page.command('Fetch.failRequest', {
                    requestId,
                    errorReason: 'ConnectionReset',
                });
            else void page.command('Fetch.continueRequest', { requestId });
        });
        await setupWorkspace(page, url, {
            project: 'psychopy-stroop-data-starter',
            width: 1320,
            height: 840,
            deviceScaleFactor: 1,
        });
        off();
        await page.command('Fetch.disable');
        assert.equal(requests, 2);
        await waitFor(page, { selector: '.protocol-intro', contains: 'Press Play' });
        await click({ selector: '[data-walkthrough-target="explore.play"]' });
        await waitFor(page, {
            selector: 'form[data-protocol-form="participation"]',
            contains: 'voluntary',
        });
        await waitFor(page, {
            selector: 'form[data-protocol-form="participation"]',
            contains: 'ink colour',
        });
        await click({
            selector: 'form[data-protocol-form="participation"] input[type="checkbox"]',
        });
        await click({ selector: 'form[data-protocol-form="participation"] button[type="submit"]' });
        await waitFor(page, { selector: '.scientific-canvas', contains: 'Choose the ink colour' });
        const keys = {
            'rgb(255, 102, 102)': 'R',
            'rgb(85, 204, 85)': 'G',
            'rgb(102, 153, 255)': 'B',
        };
        for (let i = 0; i < 24; i++) {
            const color = await page.evaluate(
                `[...document.querySelectorAll('.simulation-viewport .scientific-canvas *')].filter(n=>/^(RED|GREEN|BLUE)$/.test(n.textContent)).map(n=>getComputedStyle(n).color).at(-1)`,
            );
            const key = keys[color];
            assert.ok(key, color);
            const answer = i === 0 ? (key === 'R' ? 'B' : 'R') : key;
            for (const type of ['keyDown', 'keyUp'])
                await page.command('Input.dispatchKeyEvent', {
                    type,
                    key: answer.toLowerCase(),
                    code: `Key${answer}`,
                    windowsVirtualKeyCode: answer.charCodeAt(0),
                });
            await waitFor(page, {
                selector: '.simulation-viewport output',
                contains: i === 23 ? 'Protocol completed' : `Responses: ${i + 1}`,
            });
            await delay(100);
        }
        await waitFor(page, { selector: '.protocol-rows tbody tr' });
        assert.equal(
            await page.evaluate("document.querySelectorAll('.protocol-times meter').length"),
            2,
        );
        assert.equal(
            await page.evaluate("document.querySelectorAll('.protocol-rows tbody tr').length"),
            24,
        );
        await waitFor(page, {
            selector: '.simulation-viewport output',
            contains: 'Correct: 23/24',
        });
        await click({ selector: '.primary-viewport .action-family summary', label: 'Add view' });
        await click({ selector: '.primary-viewport button[aria-label="Response time (ms)"]' });
        await waitFor(page, {
            selector: '[data-capture-control="graph.figure"]',
            contains: 'congruent',
        });
        await click({ id: 'navigation.datasets' });
        for (const text of ['Open dataset library', 'Open dataset', 'participant-summary.csv'])
            await click({ selector: 'button', text });
        await waitFor(page, { selector: 'dialog .table-viewport', contains: 'sim-01' });
        await click({ selector: 'dialog button', text: 'Show source text' });
        await waitFor(page, { selector: 'dialog pre', contains: 'Congruent RT (ms)' });
        await page.command('Input.dispatchKeyEvent', {
            type: 'keyDown',
            key: 'Escape',
            code: 'Escape',
            windowsVirtualKeyCode: 27,
        });
        await waitFor(page, { selector: 'body:not(:has(dialog[open]))' });
        await click({ selector: 'button', text: 'sim-01-valid-reaction-times.signals.csv' });
        await waitFor(page, { selector: 'dialog .scientific-signal-plot' });
    });
});
