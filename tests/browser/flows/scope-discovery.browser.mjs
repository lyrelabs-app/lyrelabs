// tests/browser/flows/scope-discovery.browser.mjs
import assert from 'node:assert/strict';

import { runAction, waitFor } from '../../../scripts/capture/actions.mjs';
import { withCapturePage } from '../../../scripts/capture/browser.mjs';
import { setupWorkspace, withWorkspaceServer } from '../../../scripts/capture/workspace.mjs';

await withWorkspaceServer({ port: process.env.LYRELABS_TEST_PORT ?? '8876' }, (url) =>
    withCapturePage(async (page) => {
        const click = (target) => runAction(page, { op: 'click', target });
        const navigate = (id) => click({ id: `navigation.${id}` });
        const has = (selector) =>
            page.evaluate(`!!document.querySelector(${JSON.stringify(selector)})`);
        const environment = async () => {
            await navigate('environments');
            await waitFor(page, { id: 'environments.editor' });
        };
        async function toggle(...tasks) {
            await click({ role: 'button', label: 'Edit project details' });
            await click({ selector: '.project-scope-action button' });
            await waitFor(page, { selector: '.task-grid input' });
            for (const task of tasks) {
                const target = `.task-choice:has([aria-label="Configure ${task}"])`;
                await page.evaluate(
                    `document.querySelector(${JSON.stringify(target)}).closest('details').open=true`,
                );
                await click({ selector: `${target} input` });
            }
            await click({ role: 'button', message: 'Apply' });
            await click({ role: 'button', message: 'Cancel' });
        }
        await setupWorkspace(page, url, {
            project: 'physical-shock-waves',
            width: 1680,
            height: 920,
            deviceScaleFactor: 1,
        });
        await environment();
        const study = 'input[accept*=psyexp]';
        const circuits = { role: 'button', message: 'Circuits' };
        assert.equal(await has(study), false);
        await toggle('Experimental protocols', 'Electrical circuits and logic');
        await waitFor(page, circuits);
        assert.ok(await has(study));
        await click(circuits);
        await waitFor(page, {
            selector: '[data-walkthrough-target="environments.circuits.editor"]:not([hidden])',
        });
        await toggle('Electrical circuits and logic');
        await waitFor(page, {
            selector:
                '.environment-page:not([hidden]) [data-walkthrough-target="environments.import"]',
        });
        assert.ok(await has(study));
        assert.equal(
            await has('[data-walkthrough-target="environments.circuits.editor"]:not([hidden])'),
            false,
        );
        await toggle('Experimental protocols', 'Electrical circuits and logic');
        assert.equal(await has(study), false);
        await waitFor(page, circuits);
        await navigate('plugins');
        await click({
            role: 'button',
            messageContains: 'Compose interactive environments',
            within: '#plugins',
        });
        await waitFor(page, {
            selector: '#plugins .viewer-choice[aria-pressed=false]:not(:disabled)',
        });
        assert.equal(await has('[data-walkthrough-target="navigation.environments"]'), false);
        assert.equal(await has('[data-walkthrough-target="navigation.circuits"]'), true);
        await click({ selector: '#plugins .viewer-choice[data-capture-key="circuits"]' });
        await waitFor(page, {
            selector: '#plugins .viewer-choice[data-capture-key="circuits"][aria-pressed=false]',
        });
        assert.equal(await has('[data-walkthrough-target="navigation.circuits"]'), false);
        await navigate('flows');
        await click({ role: 'summary', within: { id: 'flows.import' } });
        await waitFor(page, {
            role: 'button',
            message: 'Import SPICE',
            within: { id: 'flows.import' },
        });
        assert.equal(await has('[data-walkthrough-target="circuits.open"]'), false);
        console.log(
            'Scope changes update live editors. Disabling Environments leaves the Flow adapters available.',
        );
    }),
);
