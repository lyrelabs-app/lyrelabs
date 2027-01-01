// tests/browser/workspace/plugin-discovery.browser.mjs
import assert from 'node:assert/strict';

import { runAction, waitFor } from '../../../scripts/capture/actions.mjs';
import { withCapturePage } from '../../../scripts/capture/browser.mjs';
import { setupWorkspace, withWorkspaceServer } from '../../../scripts/capture/workspace.mjs';

await withWorkspaceServer({ port: process.env.LYRELABS_TEST_PORT ?? '8871' }, (url) =>
    withCapturePage(async (page) => {
        await setupWorkspace(page, url, {
            project: 'physical-modelica',
            stage: 'dismiss',
            width: 1800,
            height: 920,
            deviceScaleFactor: 1,
        });
        const click = (target) => runAction(page, { op: 'click', target });
        const navigate = (id) => click({ id: `navigation.${id}` });
        const has = (selector) =>
            page.evaluate(`!!document.querySelector(${JSON.stringify(selector)})`);
        const mode = (message) =>
            click({ role: 'button', message, within: '.flow-document-toolbar' });
        const contains = async (selector, text) =>
            page.evaluate(
                'Array.from(document.querySelectorAll(' +
                    JSON.stringify(selector) +
                    ')).some(node=>node.textContent.includes(' +
                    JSON.stringify(text) +
                    '))',
            );
        const toggle = async (enabled, tools) => {
            await navigate('plugins');
            for (const [id, description] of tools) {
                await click({ role: 'button', messageContains: description, within: '#plugins' });
                const nav = `[data-walkthrough-target="navigation.${id}"]`;
                await waitFor(page, { selector: enabled ? nav : `body:not(:has(${nav}))` });
            }
        };
        const checkIDE = async (enabled) => {
            await navigate('environments');
            await waitFor(page, { selector: '.flow-document-toolbar' });
            await mode('JSON');
            await waitFor(page, {
                selector: '.flow-document-toolbar button[aria-pressed=true]:last-child',
            });
            for (const action of ['Edit in IDE', 'Load IDE edits'])
                assert.equal(await contains('.flow-document-toolbar', action), enabled, action);
            await mode('Visual');
        };
        const check = async (enabled) => {
            await navigate('flows');
            await waitFor(page, { id: 'flows.toolbar' });
            assert.equal(
                await has('[data-walkthrough-target="circuits.open"]'),
                enabled,
                'circuit handoff',
            );
            await navigate('explore');
            const menu = '[data-walkthrough-target="explore.datasets"]';
            await waitFor(page, { id: 'page.explore' });
            if (enabled) {
                await waitFor(page, {
                    role: 'button',
                    label: 'Choose dataset sample',
                    within: menu,
                });
                await click({ role: 'summary', within: menu });
                await waitFor(page, {
                    role: 'button',
                    message: 'Open datasets in Explore',
                    within: menu,
                });
                await click({ role: 'summary', within: menu });
            } else {
                assert.equal(await has(menu), false, 'Dataset actions require the Datasets plugin');
            }
        };
        await waitFor(page, { id: 'page.flows' });
        await runAction(page, {
            op: 'select',
            target: { role: 'select', label: 'Flow' },
            value: '["physical-modelica-workflow",1,"charging"]',
        });
        await waitFor(page, { id: 'circuits.open' });
        const ide = [['ide', 'Edit revisioned laboratory']];
        const pages = [
            ['datasets', 'Build, collect, annotate'],
            ['environments', 'Compose interactive environments'],
            ['circuits', 'Edit circuits, import schematics'],
        ];
        await checkIDE(true);
        await toggle(false, ide);
        await checkIDE(false);
        await toggle(true, ide);
        await checkIDE(true);
        await check(true);
        await toggle(false, pages);
        await check(false);
        await toggle(true, pages);
        await check(true);
        console.log(
            'Disabling and restoring IDE, Environments, Circuits and Datasets updates mounted tools and preserves local actions.',
        );
    }),
);
