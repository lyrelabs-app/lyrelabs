// tests/browser/authoring/form-viewers.browser.mjs
import assert from 'node:assert/strict';

import { runAction, waitFor } from '../../../scripts/capture/actions.mjs';
import { withCapturePage } from '../../../scripts/capture/browser.mjs';
import { plan, resolveClip } from '../../../scripts/capture/plans.mjs';
import { setupWorkspace, withWorkspaceServer } from '../../../scripts/capture/workspace.mjs';

const clip = resolveClip(plan.clips.find((entry) => entry.id === 'form-viewers'));
await withWorkspaceServer({ port: '8088' }, async (url) => {
    await withCapturePage(async (page) => {
        await setupWorkspace(page, url, {
            project: clip.project,
            width: clip.width,
            height: clip.height,
            deviceScaleFactor: 1,
        });
        for (const action of [...clip.setupActions, ...clip.actions]) {
            await runAction(page, action);
            if (action.target?.label === 'Forms') {
                await waitFor(page, { selector: '.form-page-body' });
                const overflow = await page.evaluate(`
                    Array.from(document.querySelectorAll('.form-designer, .form-page-body, .form-page-controls'),
                        el => el.scrollWidth - el.clientWidth)
                `);
                assert.ok(overflow.length && overflow.every((width) => width <= 1));
            }
            if (action.target?.message === 'View patterns') {
                await waitFor(page, { selector: '.question-viewers > :nth-child(2)' });
                assert.equal(
                    await page.evaluate(
                        "document.querySelectorAll('.question-viewers > *').length",
                    ),
                    2,
                );
            }
            if (action.target?.message === 'Review answers')
                await waitFor(page, { selector: 'form dd', text: 'Annotations · 1' });
        }
        await waitFor(page, { selector: 'output', contains: 'Protocol saved in Sessions' });
    });
});
