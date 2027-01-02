// tests/browser/authoring/experiment-schedule.browser.mjs
import assert from 'node:assert/strict';

import { runAction, waitFor } from '../../../scripts/capture/actions.mjs';
import { withCapturePage } from '../../../scripts/capture/browser.mjs';
import { setupWorkspace, withWorkspaceServer } from '../../../scripts/capture/workspace.mjs';

await withWorkspaceServer({ port: '8097' }, async (url) => {
    await withCapturePage(async (page) => {
        const click = (target) => runAction(page, { op: 'click', target });
        await setupWorkspace(page, url, {
            project: 'form-workshop-starter',
            width: 1540,
            height: 940,
            deviceScaleFactor: 1,
        });
        await click({ selector: 'button', text: 'Open experiment' });
        await click({ selector: '.experiment-content button', text: 'Participant view' });
        await waitFor(page, { selector: 'dialog[open][aria-label="Participant view"]' });
        await click({ selector: 'dialog summary', text: 'Navigation and appearance' });
        await waitFor(page, {
            selector: 'dialog[open] details[open] summary',
            text: 'Schedule and editing',
        });
        await click({ selector: 'dialog details[open] summary', text: 'Schedule and editing' });
        await page.evaluate(`(() => {
            const input = document.querySelector('dialog input[placeholder="No limit"]');
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'3');
            input.dispatchEvent(new Event('input',{bubbles:true}));
        })()`);
        await click({ selector: 'dialog button', text: 'Save and preview' });
        await waitFor(page, { selector: 'form[data-protocol-form="participation"]' });
        await waitFor(page, { selector: '.modal-footer time' });
        assert.match(
            await page.evaluate("document.querySelector('.modal-footer time').textContent"),
            /Time remaining/,
        );
        await waitFor(page, { selector: '.participant-completion', contains: 'Time expired' });
    });
});
