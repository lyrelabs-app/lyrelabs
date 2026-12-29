// tests/browser/authoring/form-python.browser.mjs
import { runAction, waitFor } from '../../../scripts/capture/actions.mjs';
import { withCapturePage } from '../../../scripts/capture/browser.mjs';
import { setupWorkspace, withWorkspaceServer } from '../../../scripts/capture/workspace.mjs';

await withWorkspaceServer({ port: '8087' }, async (url) => {
    await withCapturePage(async (page) => {
        const click = (target) => runAction(page, { op: 'click', target });
        await setupWorkspace(page, url, {
            project: 'form-python-starter',
            width: 1640,
            height: 920,
        });
        await click({ label: 'Run protocol' });
        await runAction(page, {
            op: 'type',
            target: { selector: 'form .cm-content' },
            value: [
                'speed = 1.5',
                'reaction = 0.2',
                'deceleration = 2.5',
                'braking = speed**2 / (2 * deceleration)',
                'print(braking + speed * reaction)',
            ].join('\n'),
        });
        await click({ selector: 'form button', text: 'Run Python' });
        await waitFor(page, { selector: 'form pre', text: '0.75' }, 30000);
        await runAction(page, {
            op: 'input',
            target: { selector: 'form input[name="distance"]' },
            value: '0.75',
        });
        await click({ selector: 'form input[value="It quadruples"]' });
        await click({ selector: 'form button[type="submit"]' });
        await waitFor(page, { selector: 'form[data-protocol-form="review"]' });
        await click({ selector: 'form input[type="checkbox"]' });
        await click({ selector: 'form button[type="submit"]' });
        await waitFor(page, { selector: 'output', contains: 'Score · 3/3' });
        await click({ label: 'Save protocol session' });
        await waitFor(page, { selector: 'output', contains: 'Protocol saved in Sessions' });
    });
});
