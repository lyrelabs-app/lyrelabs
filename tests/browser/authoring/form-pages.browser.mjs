// tests/browser/authoring/form-pages.browser.mjs
import assert from 'node:assert/strict';

import { runAction, waitFor } from '../../../scripts/capture/actions.mjs';
import { withCapturePage } from '../../../scripts/capture/browser.mjs';
import { setupWorkspace, withWorkspaceServer } from '../../../scripts/capture/workspace.mjs';

await withWorkspaceServer({ port: '8086' }, async (url) => {
    await withCapturePage(async (page) => {
        const click = (target) => runAction(page, { op: 'click', target });
        await setupWorkspace(page, url, {
            project: 'form-workshop-starter',
            width: 1540,
            height: 940,
        });
        await click({ id: 'navigation.experiments' });
        const selector = '#experiments .workspace-bar select';
        await waitFor(page, { selector });
        const designs = () =>
            page.evaluate(
                `[...document.querySelector('${selector}').options].map(item => item.value)`,
            );
        const original = await designs();
        assert.equal(original.length, 1);
        await click({ label: 'Preview as participant' });
        await waitFor(page, {
            selector: 'form[data-protocol-form="participation"]',
            contains: 'voluntary',
        });
        await click({
            selector: 'form[data-protocol-form="participation"] input[type="checkbox"]',
        });
        await click({ selector: 'form[data-protocol-form="participation"] button[type="submit"]' });
        for (const id of ['gain', 'loss', 'framing']) {
            const form = 'form[data-protocol-form="' + id + '"]';
            await waitFor(page, { selector: form });
            await click({ selector: form + ' input[type=radio]' });
            await click({ selector: form + ' button[type=submit]' });
        }
        await waitFor(page, { selector: '.participant-completion', contains: 'Preview complete' });
        await click({ selector: '.modal-footer button:enabled', text: 'Close' });
        await waitFor(page, { selector: 'body:not(:has(dialog[open]))' });
        await click({ id: 'navigation.explore' });
        await click({ selector: 'button', text: 'Open experiment' });
        await waitFor(page, { selector });
        assert.deepEqual(await designs(), original);
        await click({ selector: '#experiments button[aria-label="Create experiment"]' });
        await runAction(page, {
            op: 'input',
            target: { selector: 'dialog[open] input[required]' },
            value: 'Risk preferences',
        });
        await click({ selector: 'dialog[open] button', text: 'Create experiment' });
        await waitFor(page, { selector: `${selector}:has(option:nth-of-type(2):checked)` });
        const next = await designs();
        assert.equal(next.length, 2);
        assert.equal(next[0], original[0]);
        assert.notEqual(next[1], next[0]);
    });
});
