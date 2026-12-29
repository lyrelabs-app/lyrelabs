// scripts/test-apps.mjs
// Check the shared workspace contracts and edit a publication across two applications.
import assert from 'node:assert/strict';
import { fork, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';

import { withChromiumPage } from '../../core/scripts/browser/cdp.mjs';
import { loopbackIce } from '../../core/scripts/browser/loopback-ice.mjs';
import { runAction, waitFor } from '../../core/scripts/capture/actions.mjs';
import { setupWorkspace, withWorkspaceServer } from '../../core/scripts/capture/workspace.mjs';

const port = process.env.LYRELABS_PORT || '8173';
const url = `http://127.0.0.1:${port}/lyrelabs/`;
const click = (page, selector, text) =>
    runAction(page, {
        op: 'click',
        target: { selector, text },
        timeoutMs: 15000,
    });
async function until(page, expression, label) {
    for (let attempt = 0; attempt < 150; attempt++) {
        if (await page.evaluate(expression)) return;
        await pause(150);
    }
    throw Error(label);
}
const options = {
    webrtcLoopback: true,
    headed: process.env.LYRELABS_TEST_HEADED === '1',
    gpu: process.env.LYRELABS_CAPTURE_GPU ?? 'auto',
};
const ice = await loopbackIce();
const server = spawn(
    process.execPath,
    ['../core/scripts/build/serve.mjs', '--preview', '--site', '--port', port],
    {
        env: { ...process.env, LYRELABS_PREVIEW_ROOT: process.cwd() },
        stdio: ['ignore', 'pipe', 'inherit'],
    },
);
const signal = fork(
    '../core/scripts/runtime/chelys-loopback.mjs',
    ['server', `${process.cwd()}/node_modules/y-webrtc/bin/server.js`],
    { silent: true },
);
try {
    const [[signaling]] = await Promise.all([
        once(signal, 'message', { signal: AbortSignal.timeout(10000) }),
        once(server.stdout, 'data', { signal: AbortSignal.timeout(10000) }),
    ]);
    await withChromiumPage(async (page) => {
        const navigation = new Map();
        const icons = new Set();
        const captures = process.env.LYRELABS_TEST_SCREENSHOTS;
        if (captures) mkdirSync(captures, { recursive: true });
        for (const id of readdirSync('dist/site').sort()) {
            if (!existsSync(`dist/site/${id}/manifest.webmanifest`)) continue;
            await page.command('Page.navigate', {
                url: new URL(`../${id}/`, url).href,
            });
            const { appConfig } = await import(`../dist/site/${id}/src/app-config.js`);
            const docs = new URL(`/docs/${id}/`, appConfig.siteUrl).href;
            await waitFor(page, { selector: `.auth-links a[href="${docs}"]` }, 20000);
            const { bundledPlugins } = await import(
                `../dist/site/${id}/src/catalogue/generated/bundled-plugins.js`
            );
            for (const plugin of bundledPlugins) {
                for (const { id: key, order, icon } of plugin.pages ?? []) {
                    const entry = { order, icon };
                    if (navigation.has(key))
                        assert.deepEqual(entry, navigation.get(key), `${id} navigation for ${key}`);
                    navigation.set(key, entry);
                }
            }
            const mark = await page.evaluate(`(async () => {
                const style = getComputedStyle(document.querySelector('.brand-wordmark'));
                const image = new Image();
                const url = style.maskImage === 'none' ? style.backgroundImage : style.maskImage;
                image.src = JSON.parse(url.slice(4, -1));
                await image.decode();
                await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
                const response = await fetch('./assets/favicon.svg');
                return response.ok ? response.text() : '';
            })()`);
            assert.match(mark, /<svg\b/);
            assert.ok(!icons.has(mark), `Duplicate application icon for ${id}`);
            icons.add(mark);
            if (captures) writeFileSync(join(captures, `${id}.png`), await page.screenshot());
            if (id === 'lyrelabs') {
                const color =
                    'getComputedStyle(document.querySelector(".brand-wordmark")).backgroundColor';
                const before = await page.evaluate(color);
                await click(page, '.auth-preferences button[aria-label*="theme"]');
                await until(
                    page,
                    `${color} !== ${JSON.stringify(before)}`,
                    'Theme did not update the logo',
                );
            }
            console.log(`Opened ${id} and checked its documentation link.`);
        }
    }, options);
    await withWorkspaceServer({ url }, () =>
        withChromiumPage(
            (host) =>
                withChromiumPage(async (peer) => {
                    const pages = [host, peer];
                    const publication = new URL('../texlyre/', url);
                    const catalogue = await fetch(
                        new URL('examples/projects/index.json', publication),
                    ).then((r) => r.json());
                    const ids = catalogue.templates.map((item) => item.id);
                    assert.ok(ids.includes('texlyre-typst') && !ids.includes('robot-chess'));
                    for (const page of pages)
                        await page.command('Page.addScriptToEvaluateOnNewDocument', {
                            source: `window.RTCPeerConnection=class extends RTCPeerConnection{constructor(c){super({...c,iceServers:${JSON.stringify(ice.servers)}})}};`,
                        });
                    const size = { width: 1400, height: 840, deviceScaleFactor: 1 };
                    await Promise.all([
                        setupWorkspace(host, url, { ...size, project: 'texlyre-typst' }),
                        setupWorkspace(peer, publication.href, {
                            ...size,
                            stage: 'account',
                        }),
                    ]);
                    for (const page of pages)
                        await page.evaluate(`(()=>{
            const key='texlyre-user-'+localStorage.getItem('lyrelabs-current-user')+'-settings';
            localStorage.setItem(key,JSON.stringify({...JSON.parse(localStorage.getItem(key)||'{}'),'collab-signaling-servers':'ws://127.0.0.1:${signaling}/'}));
        })()`);
                    const project = await host.evaluate('location.href');
                    await host.command('Page.navigate', { url: publication.href });
                    await waitFor(
                        host,
                        {
                            selector: '.project-title',
                            text: 'Publication · Typst lab note',
                        },
                        30000,
                    );
                    assert.equal(
                        await host.evaluate("document.querySelectorAll('.project-card').length"),
                        1,
                    );
                    publication.hash = new URL(project).hash;
                    await Promise.all([
                        host.command('Page.navigate', { url: project }),
                        peer.command('Page.navigate', { url: publication.href }),
                    ]);
                    await click(peer, 'dialog form button.primary', 'Open project');
                    await waitFor(
                        host,
                        { selector: '.project-collaborators small', text: '2 connected' },
                        25000,
                    );
                    await click(host, 'button[aria-label="Share project"]');
                    await click(
                        host,
                        'dialog label',
                        'Share all saved file projects until this workspace closes',
                    );
                    await click(peer, 'button', 'Review files');
                    await until(
                        peer,
                        `(()=>{const receive=[...document.querySelectorAll('dialog button')].find(b=>b.textContent.trim()==='Receive'&&!b.disabled);if(!receive)return false;receive.click();return true})()`,
                        'No saved file offer',
                    );
                    await until(
                        peer,
                        "[...document.querySelectorAll('.ide-tree-select')].some(b=>b.textContent.includes('main.typ'))",
                        'File did not arrive',
                    );
                    const editor = '.cm-editor .cm-content[contenteditable=true]';
                    for (const page of pages) {
                        await page.command('Input.dispatchKeyEvent', {
                            type: 'keyDown',
                            key: 'Escape',
                            code: 'Escape',
                            windowsVirtualKeyCode: 27,
                        });
                        await click(page, '.ide-tree-select', 'main.typ');
                        await waitFor(page, { selector: editor }, 15000);
                    }
                    const menu = (page) =>
                        page.evaluate(
                            "document.querySelector('.ide-tree-actions summary').click()",
                        );
                    await menu(host);
                    await click(host, '.toolbar-menu-content button', 'Share for live editing');
                    await click(host, 'dialog button.primary');
                    await menu(peer);
                    await until(
                        peer,
                        '/Join live editing|Leave live editing/.test(document.body.innerText)',
                        'Document was not shared',
                    );
                    if (
                        await peer.evaluate("document.body.innerText.includes('Join live editing')")
                    )
                        await click(peer, '.toolbar-menu-content button', 'Join live editing');
                    else await menu(peer);
                    for (const [writer, reader, marker] of [
                        [host, peer, 'LyreLabs'],
                        [peer, host, 'TeXlyre'],
                    ]) {
                        await writer.evaluate(`document.querySelector('${editor}').focus()`);
                        await writer.command('Input.insertText', {
                            text: `// ${marker} change `,
                        });
                        await until(
                            reader,
                            `document.querySelector('${editor}').textContent.includes('${marker} change')`,
                            `${marker} edit did not reach the other app`,
                        );
                    }
                    console.log(
                        'Shared the Typst project, transferred main.typ and received live edits in both apps.',
                    );
                }, options),
            options,
        ),
    );
} finally {
    signal.kill();
    server.kill();
    ice.close();
}
