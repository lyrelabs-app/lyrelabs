// tests/browser/workspace/app-consistency.browser.mjs

import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { runAction, waitFor } from '../../../scripts/capture/actions.mjs';
import { withCapturePage } from '../../../scripts/capture/browser.mjs';
import { setupWorkspace, withWorkspaceServer } from '../../../scripts/capture/workspace.mjs';

const url = process.env.LAB_APP_URL;

const folder = process.env.WORKSPACE_SCREENSHOTS || 'test-artifacts/app-consistency';
await mkdir(folder, { recursive: true });
const expected = [
    'explore',
    'sessions',
    'models',
    'evaluation',
    'flows',
    'plugins',
    'datasets',
    'environments',
    'ide',
    'chat',
];
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
await withWorkspaceServer({ url, port: process.env.LYRELABS_TEST_PORT ?? '8876' }, (base) =>
    withCapturePage(async (page) => {
        const errors = [];
        page.on((event) => {
            if (event.method === 'Runtime.exceptionThrown')
                errors.push(
                    event.params.exceptionDetails.exception?.description ||
                        event.params.exceptionDetails.text,
                );
        });
        const wait = async (expression) => {
            for (let i = 0; i < 100; i++) {
                if (await page.evaluate(expression)) return;
                await delay(200);
            }
            throw Error(`Condition not reached: ${expression}`);
        };
        await setupWorkspace(page, base, {
            project: 'photographic-inspection-starter',
            stage: 'project',
            theme: process.env.LYRELABS_TEST_THEME || 'dark',
            language: process.env.LYRELABS_TEST_LANGUAGE || 'en',
            width: 1440,
            height: 900,
            deviceScaleFactor: 1,
        });
        // This example opens its guide after the photographs have loaded.
        await waitFor(page, { control: 'walkthrough.dismiss' });
        await page.evaluate(
            `document.querySelector('[data-capture-control="walkthrough.dismiss"]').click()`,
        );
        await wait(`!document.querySelector('[data-capture-control="walkthrough.dismiss"]')`);
        await waitFor(page, { id: 'navigation.explore' });
        const report = [];
        const missing = [];
        const navigation = await page.evaluate(
            "Array.from(document.querySelectorAll('.sidebar [data-page]'), (item) => item.dataset.page)",
        );
        for (const id of new Set([...expected, ...navigation])) {
            const selector = `[data-page="${id}"]`;
            if (!(await page.evaluate(`!!document.querySelector(${JSON.stringify(selector)})`))) {
                missing.push(id);
                continue;
            }
            await page.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
            await wait(`!!document.querySelector('#${id}:not([hidden])')`);
            await delay(600);
            const metrics = await page.evaluate(
                `(() => {const p=document.querySelector('#${id}'),main=document.querySelector('.workspace-pages'),rect=e=>e.getBoundingClientRect();return {page:'${id}',bar:p.querySelector('.workspace-bar')?.getBoundingClientRect().height,verticalOverflow:main.scrollHeight-main.clientHeight,horizontalOverflow:main.scrollWidth-main.clientWidth,viewportBottom:rect(main).bottom,pageBottom:rect(p).bottom,headers:[...p.querySelectorAll('.panel-header,.flow-headbar,.environment-header,.dock-panel-header')].filter(e=>e.getClientRects().length).map(e=>({text:e.innerText,height:rect(e).height,font:getComputedStyle(e).fontSize}))};})()`,
            );
            const footer = await page.evaluate(`(() => {
                const bars = [...document.querySelectorAll('.workspace-status')].filter(bar=>bar.getClientRects().length);
                const bar = bars[0];
                return {count:bars.length,page:bar?.dataset.statusPage,messages:bar?.querySelectorAll(':scope > output').length,overflow:bar?.scrollWidth-bar?.clientWidth,connections:!!bar?.querySelector('.workspace-status-connections')};
            })()`);
            assert.equal(footer.count, 1, id);
            assert.equal(footer.page, id);
            assert(footer.messages <= 1 && footer.overflow <= 1, JSON.stringify({ id, footer }));
            if (id !== 'ide') assert.equal(footer.connections, false, id);
            if (id === 'chat') {
                assert(
                    await page.evaluate(`!!document.querySelector('#chat .plugin-pin-heading .segmented-control')
                    && !!document.querySelector('.workspace-status .workspace-status-tools .icon-button')
                    && !document.querySelector('#chat .project-conversation .chat-toolbar')`),
                );
            }
            if (id === 'flows') {
                assert(
                    await page.evaluate(
                        `!!document.querySelector('footer[data-status-page="flows"] .workspace-status-tools output[title]')`,
                    ),
                );
            }
            report.push(metrics);
            await writeFile(join(folder, `app-${id}.png`), await page.screenshot());
        }
        await runAction(page, { op: 'click', target: { id: 'navigation.plugins' } });
        for (const id of ['ide', 'datasets', 'environments', 'chat']) {
            const control = { role: 'button', key: id, within: { id: 'page.plugins' } };
            for (const enabled of [false, true]) {
                await runAction(page, { op: 'click', target: control });
                await wait(`!!document.querySelector('[data-page="${id}"]') === ${enabled}`);
                await wait(
                    `!!document.querySelector('#plugins [data-capture-key="${id}"][aria-pressed="${enabled}"]:enabled')`,
                );
            }
        }
        for (const id of expected) await waitFor(page, { id: `navigation.${id}` });
        await writeFile(
            join(folder, 'app-audit.json'),
            JSON.stringify({ report, missing, errors }, null, 2),
        );
        assert.equal(
            missing.length,
            0,
            `Pages unavailable: ${missing.join(', ')}. Enable the required plugins/project scope.`,
        );
        assert.equal(errors.length, 0, errors.join('\n'));
        assert(
            report.every(
                (p) => p.horizontalOverflow <= 1 && p.verticalOverflow <= 1 && p.bar === 40,
            ),
            JSON.stringify(report),
        );
    }),
);
