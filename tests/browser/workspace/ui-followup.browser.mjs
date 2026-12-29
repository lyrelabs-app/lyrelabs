// tests/browser/workspace/ui-followup.browser.mjs

import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { withChromiumPage } from '../../helpers/browser-cdp.mjs';
import { loadStylesheet as stylesheet } from '../../helpers/stylesheet.mjs';

const css =
    (await stylesheet('src/styles/global.css')) +
    '\n' +
    (await stylesheet('src/styles/components/scene-editor.css')) +
    '\n' +
    (await stylesheet('packages/plugins/ide/styles/ide.css'));
const screenshots = process.env.WORKSPACE_SCREENSHOTS;
if (screenshots) await mkdir(screenshots, { recursive: true });
const doc = (body) =>
    `<!doctype html><html><head><style>${css}</style></head><body>${body}</body></html>`;
const shell = (content, cls = 'workspace-pages') =>
    `<div class="shell"><aside class="sidebar"><nav><button>E</button></nav></aside><div class="workspace-main"><header class="project-bar"><strong>2D road driving</strong><button>Settings</button></header><main class="workspace-scroll ${cls}">${content}</main></div></div>`;
const header = (label) => `<div class="panel-header"><b>${label}</b><button>Options</button></div>`;
const long = Array.from({ length: 40 }, (_, i) => `<div class="padded">Source ${i + 1}</div>`).join(
    '',
);
await withChromiumPage(async (page) => {
    for (const width of [1100, 1600]) {
        await page.viewport(width, 800);
        await page.document(
            doc(
                shell(
                    `<section id="explore" class="page"><div class="dock-layout workspace" data-stacked="false"><div class="mainpane timeline-sticky"><div class="panel viewer">${header('Live experiment')}<div class="explore-renderer"><div class="live-capture"><div class="compact-field-row resource-pager"><input type="search" placeholder="Search resources"><button>First</button></div><div class="live-viewport-composition"><div class="panel padded" style="min-height:1000px">Simulation environment</div></div></div></div><div class="explore-status-slot"><output></output></div></div><div class="panel timeline">${header('Session timeline')}<div class="timeline-scroll">${long}</div></div></div><aside class="panel dock-panel" data-dock-side="end" data-collapsed="false" style="--dock-width:260px"><div class="dock-panel-header"><b>Inspector</b></div><div class="dock-panel-content"><div class="dock-panel-body">${long}</div></div></aside></div></section>`,
                ),
            ),
        );
        const result = await page.evaluate(
            `(() => {const main=document.querySelector('main'),dock=document.querySelector('.dock-layout'),timeline=document.querySelector('.timeline'),inspector=document.querySelector('.dock-panel-body');return {outerOverflow:main.scrollHeight-main.clientHeight, bottom:dock.getBoundingClientRect().bottom, limit:main.getBoundingClientRect().bottom, timeline:timeline.getBoundingClientRect().bottom, inspectorScroll:inspector.scrollHeight>inspector.clientHeight, inspectorBottom:document.querySelector('.dock-panel').getBoundingClientRect().bottom}})()`,
        );
        assert(
            result.outerOverflow <= 1 &&
                result.bottom <= result.limit &&
                Math.abs(result.timeline - result.inspectorBottom) <= 1 &&
                result.inspectorScroll,
            JSON.stringify(result),
        );
        if (screenshots && width === 1600)
            await writeFile(join(screenshots, 'explore-bounded.png'), await page.screenshot());
    }
    await page.document(
        doc(
            shell(
                `<div class="catalogue-content"><header class="workspace-bar"><h1>All projects</h1><div class="actions wrap catalogue-actions header-actions"><button>Example projects</button><button class="primary">New project</button></div></header><section class="panel catalogue-panel"><div class="catalogue-toolbar"><input type="search" placeholder="Search projects or tags…"><select><option>All groups</option></select><select><option>Recent</option></select></div><div class="catalogue-list-scroll">${long}</div></section></div>`,
                'catalogue-main',
            ),
        ),
    );
    const sticky = await page.evaluate(
        `(() => {const main=document.querySelector('.catalogue-list-scroll'),heading=document.querySelector('.catalogue-toolbar'),input=heading.querySelector('input'),a=heading.getBoundingClientRect().top;main.scrollTop=450;return {delta:Math.abs(heading.getBoundingClientRect().top-a),height:heading.getBoundingClientRect().height,input:input.getBoundingClientRect().height,scroll:main.scrollTop};})()`,
    );
    assert(
        sticky.delta <= 1 && sticky.height < 115 && sticky.input === 28 && sticky.scroll > 0,
        JSON.stringify(sticky),
    );
    if (screenshots)
        await writeFile(join(screenshots, 'catalogue-sticky.png'), await page.screenshot());
    await page.document(
        doc(
            shell(
                `<section class="page"><header class="panel environment-workspace-header"><div class="environment-header"><div class="environment-title"><select><option>2D road driving</option></select><small class="muted">Saved revision · Native 2D · Vector controls</small></div><div class="header-actions"><button>Examples</button><button>Open in Explore</button><button class="primary">Save environment</button></div></div><div class="environment-workspace-toolbar"><div class="environment-panel-toggles"><button>Scene</button><button>Timeline</button></div></div></header><section class="panel padded"><div class="section-toolbar"><strong>Trained weights</strong><label class="check-control"><input type="checkbox">Show checkpoint history</label></div><div class="compact-field-row" id="group"><label><span>Group</span><select><option>All groups</option></select></label></div><form class="form-stack"><div class="form-grid-pair"><label>Group<input value="media"></label><div class="tag-field"><label>Tags</label><div class="tag-input"><span class="tag-input-token"><span>experiment</span><button>×</button></span><span class="tag-input-token"><span>driving</span><button>×</button></span><input placeholder="Add tag…"></div></div></div></form><div class="ide-workspace" style="min-height:0;max-width:300px"><div class="toolbar-option-section"><label>Sort</label><div class="toolbar-option-sort"><select><option>Name</option></select><button>↑</button></div></div><div class="ide-selection-toolbar compact-field-row"><label class="check-control"><input type="checkbox">2 selected</label><div class="header-actions"><button>Move</button><button>Delete</button></div></div></div></section></section>`,
            ),
        ),
    );
    const geometry = await page.evaluate(
        `(() => {const r=s=>document.querySelector(s).getBoundingClientRect();const center=a=>(a.top+a.bottom)/2;return {envLabel:Math.abs(center(r('.environment-title select'))-center(r('.environment-title small'))),envButtons:Math.abs(center(r('.environment-title select'))-center(r('.environment-header .header-actions button'))),trainedGap:r('.section-toolbar label').left-r('.section-toolbar strong').right,groupGap:r('#group select').left-r('#group span').right,tagSame:Math.abs(center(r('.tag-input input'))-center(r('.tag-input-token'))),sortSame:Math.abs(center(r('.toolbar-option-sort select'))-center(r('.toolbar-option-sort button')))};})()`,
    );
    assert(
        geometry.envLabel <= 1 &&
            geometry.envButtons <= 1 &&
            geometry.trainedGap >= 12 &&
            geometry.groupGap >= 8 &&
            geometry.tagSame <= 1 &&
            geometry.sortSame <= 1,
        JSON.stringify(geometry),
    );
    if (screenshots)
        await writeFile(
            join(screenshots, 'compact-headers-tags-sort.png'),
            await page.screenshot(),
        );
});
console.log(
    'Follow-up CSS fixtures: bounded Explore with oversized content, fixed project search, inline environment header, group and trained-weight spacing, tags and sort row passed.',
);
