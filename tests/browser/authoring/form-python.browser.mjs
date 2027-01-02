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
        await click({ selector: '[data-walkthrough-target="explore.play"]' });
        await waitFor(page, {
            selector: 'form[data-protocol-form="participation"]',
            contains: 'voluntary',
        });
        await click({
            selector: 'form[data-protocol-form="participation"] input[type="checkbox"]',
        });
        await click({ selector: 'form[data-protocol-form="participation"] button[type="submit"]' });

        await waitFor(page, { selector: 'form[data-protocol-form="trace"]' });
        await click({ selector: 'form input[value="382.0"]' });
        await click({ selector: 'form button[type="submit"]' });
        await waitFor(page, { selector: 'form[data-protocol-form="range"]' });
        await runAction(page, {
            op: 'type',
            target: { selector: 'form .cm-content' },
            value: [
                'times = [420, 110, 510, 390, 480]',
                'valid = [time for time in times if time >= 200]',
                'print(sum(valid) / len(valid))',
            ].join('\n'),
        });
        await click({ selector: 'form button', text: 'Run Python' });
        await waitFor(page, { selector: 'form pre', text: '450.0' }, 30000);
        await runAction(page, {
            op: 'input',
            target: { selector: 'form input[name="mean"]' },
            value: '450',
        });
        await click({ selector: 'form input[value="Lower it"]' });
        await click({ selector: 'form button[type="submit"]' });
        await waitFor(page, { selector: 'form[data-protocol-form="review"]' });
        await click({ selector: 'form input[type="checkbox"]' });
        await click({ selector: 'form button[type="submit"]' });
        await waitFor(page, { selector: 'output', contains: 'Score · 4/4' });
        await waitFor(page, { selector: '.protocol-rows', contains: '450.0' });
        await click({ label: 'Save protocol session' });
        await waitFor(page, { selector: 'output', contains: 'Protocol saved in Sessions' });
    });
});
