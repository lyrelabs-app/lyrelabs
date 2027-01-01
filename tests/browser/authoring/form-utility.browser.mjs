// tests/browser/authoring/form-utility.browser.mjs
import assert from 'node:assert/strict';

import { runAction, waitFor } from '../../../scripts/capture/actions.mjs';
import { withCapturePage } from '../../../scripts/capture/browser.mjs';
import { setupWorkspace, withWorkspaceServer } from '../../../scripts/capture/workspace.mjs';

await withWorkspaceServer({ port: '8098' }, async (url) => {
    await withCapturePage(async (page) => {
        const click = (target) => runAction(page, { op: 'click', target });
        const choose = (value) => click({ selector: 'form input[value="' + value + '"]' });
        const submit = () => click({ selector: 'form button[type="submit"]' });
        const show = (id) => waitFor(page, { selector: 'form[data-protocol-form="' + id + '"]' });
        await setupWorkspace(page, url, {
            project: 'form-utility-starter',
            width: 1440,
            height: 900,
            deviceScaleFactor: 1,
        });
        await click({ selector: 'button', text: 'Open experiment' });
        await click({ label: 'Preview as participant' });
        await show('task');
        await waitFor(page, { selector: 'form h2 img.study-logo' });
        for (const [width, height] of [
            [1440, 900],
            [820, 670],
            [390, 844],
        ]) {
            await page.viewport(width, height, 1);
            assert.ok(
                await page.evaluate(
                    "[...document.querySelectorAll('dialog[open],form.protocol-form-surface')].every(el=>el.scrollWidth<=el.clientWidth+1)",
                ),
            );
        }
        await runAction(page, {
            op: 'select',
            target: { selector: 'form select[name="activity"]' },
            value: 'Build a flow',
        });
        await choose('All of it');
        await submit();
        await show('value');
        await choose('4');
        await choose('Less');
        await choose('Yes');
        await submit();
        await show('contrast');
        await waitFor(page, { selector: 'form .question-tile:nth-child(2) img', ready: true });
        const stacked = () =>
            page.evaluate(`(() => {
            const [a,b] = [...document.querySelectorAll('form .question-tile')]
                .map(el => el.getBoundingClientRect());
            return b.top >= a.bottom;
        })()`);
        assert.equal(await stacked(), true);
        await page.viewport(1440, 900, 1);
        assert.equal(await stacked(), false);
        await choose('Light');
        await submit();
        await show('priorities');
        await submit();
        await show('review');
        assert.equal(await page.evaluate("document.querySelectorAll('form dl').length"), 4);
        await click({ selector: 'form input[type="checkbox"]' });
        await submit();
        await waitFor(page, { selector: '.participant-completion', contains: 'Preview complete' });
        await click({ selector: '.modal-footer button:enabled', text: 'Close' });
        await waitFor(page, { selector: 'body:not(:has(dialog[open]))' });

        await page.viewport(1440, 900, 1);
        await click({ id: 'navigation.environments' });
        await click({ role: 'button', label: 'Forms' });
        await waitFor(page, {
            selector: '.flow-node-title',
            contains: 'All of it → Your experience',
        });
        await waitFor(page, { selector: '.form-page-controls select' });
        const pages = () =>
            page.evaluate("document.querySelector('.form-page-controls select').options.length");
        const original = await pages();
        await runAction(page, {
            op: 'select',
            target: { selector: '.form-page-controls select[aria-label="Add page"]' },
            value: 'poll',
        });
        assert.equal(await pages(), original + 1);
        await click({ label: 'Undo form edit' });
        assert.equal(await pages(), original);
        await click({ label: 'Redo form edit' });
        assert.equal(await pages(), original + 1);
        const shortcut = (key) =>
            page.evaluate(
                `document.querySelector('.form-page-controls select').dispatchEvent(new KeyboardEvent('keydown', {bubbles:true,cancelable:true,ctrlKey:true,key:'${key}'}))`,
            );
        await shortcut('z');
        assert.equal(await pages(), original);
        await shortcut('y');
        assert.equal(await pages(), original + 1);
        await shortcut('z');
        assert.equal(await pages(), original);
        assert.equal(
            await page.evaluate("document.querySelector('.form-page-controls select').value"),
            '0',
        );
        await click({ selector: 'summary', text: 'Appearance and messages' });
        await click({ selector: 'button', text: 'Arrange on scene' });
        const resize = { selector: 'dialog .presentation-block .block-resize-width' };
        await runAction(page, {
            op: 'key',
            target: resize,
            key: { key: 'ArrowLeft', code: 'ArrowLeft' },
        });
        await click({ selector: 'dialog button', text: 'Preview page' });
        await waitFor(page, { selector: 'dialog form[data-protocol-form="task"] .study-logo' });
        assert.equal(
            await page.evaluate(
                "getComputedStyle(document.querySelector('dialog form > fieldset > div')).gridColumn",
            ),
            '1 / span 23',
        );
    });
});
