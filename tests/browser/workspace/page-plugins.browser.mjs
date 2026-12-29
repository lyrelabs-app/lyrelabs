// tests/browser/workspace/page-plugins.browser.mjs
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';

import { withChromiumPage } from '../../../scripts/browser/cdp.mjs';
import { withWorkspaceServer } from '../../../scripts/capture/workspace.mjs';

await withWorkspaceServer({ port: process.env.LYRELABS_TEST_PORT ?? '8887' }, (url) =>
    withChromiumPage(async (page) => {
        const failures = [];
        page.on(({ method, params }) => {
            if (method === 'Runtime.exceptionThrown')
                failures.push(
                    params.exceptionDetails.exception?.description ?? params.exceptionDetails.text,
                );
        });
        await page.viewport(1440, 900);
        await page.command('Page.navigate', { url });
        const exists = (selector) =>
            page.evaluate(`!!document.querySelector(${JSON.stringify(selector)})`);
        const wait = async (selector, expected = true) => {
            for (let attempt = 0; attempt < 150; attempt++) {
                if ((await exists(selector)) === expected) return;
                await sleep(100);
            }
            assert.deepEqual(failures, []);
            throw Error(
                `Expected ${selector} to be ${expected}. ${await page.evaluate('document.body.innerText.slice(0,500)')}`,
            );
        };
        const click = async (selector) => {
            await wait(selector);
            await page.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
        };
        const clickButton = async (label) => {
            const target = `[...document.querySelectorAll('button')].find(el => !el.disabled && el.textContent.trim() === ${JSON.stringify(label)})`;
            for (let attempt = 0; attempt < 150; attempt++) {
                if (await page.evaluate(`!!${target}`)) {
                    await page.evaluate(`${target}.click()`);
                    return;
                }
                await sleep(100);
            }
            throw Error(`Could not find ${label}`);
        };
        const toggle = async (id, enable) => {
            const button = `#plugins .viewer-choice[data-capture-key="${id}"]`;
            await click(`${button}[aria-pressed="${!enable}"]:not(:disabled)`);
            await wait(`[data-page="${id}"]`, enable);
            await wait(`#${id}`, enable);
        };
        await clickButton('Continue as guest');
        await click('.auth-approval [data-capture-control="approval-privacy"]');
        await clickButton('Start guest session');
        await clickButton('New project');
        await wait('.project-name-row input');
        await page.evaluate("document.querySelector('.project-name-row input').focus()");
        await page.command('Input.insertText', { text: 'Page plugins' });
        await clickButton('Create project');
        await wait('#explore:not([hidden])');
        await click('[data-page=flows]');
        await wait('#flows:not([hidden])');
        await click('[data-page=plugins]');
        await toggle('flows', false);
        await toggle('explore', false);
        await page.command('Page.reload');
        await sleep(300);
        await wait('[data-page=plugins]');
        await wait('[data-page=flows], [data-page=explore]', false);
        await click('[data-page=plugins]');
        await toggle('explore', true);
        await toggle('flows', true);
        await click('[data-page=explore]');
        await wait('#explore:not([hidden])');
        await click('[data-page=flows]');
        await wait('#flows:not([hidden])');
        assert.deepEqual(failures, []);
        console.log('Explore and Flows unmount independently and restore after reload.');
    }),
);
