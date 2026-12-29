// tests/contracts/viewers/viewport-header.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { mountAnnotationHeader } from '../../../app/src/viewers/annotation-chrome.js';

function element() {
    return {
        children: [],
        parent: null,
        append(child) {
            child.remove();
            child.parent = this;
            this.children.push(child);
        },
        prepend(child) {
            child.remove();
            child.parent = this;
            this.children.unshift(child);
        },
        remove() {
            if (!this.parent) return;
            this.parent.children.splice(this.parent.children.indexOf(this), 1);
            this.parent = null;
        },
    };
}

test('mounted annotation creation tools belong to their own pane and clean up when unmounted', () => {
    const original = globalThis.document;
    globalThis.document = { createElement: element };
    try {
        const first = element();
        const second = element();
        const host = element();
        host.closest = () => ({ querySelector: () => first });
        const mounted = mountAnnotationHeader(host);
        assert.deepEqual(first.children, [mounted.primaryRow]);
        assert.deepEqual(second.children, []);
        assert.deepEqual(host.children, [mounted.header]);
        assert.equal(mounted.header.children.length, 0);
        mounted.dispose();
        assert.equal(first.children.length, 0);
        assert.equal(host.children.length, 0);
        host.closest = () => ({ querySelector: () => second });
        const next = mountAnnotationHeader(host);
        assert.deepEqual(second.children, [next.primaryRow]);
        next.dispose();
        assert.equal(second.children.length, 0);
        host.closest = () => null;
        const standalone = mountAnnotationHeader(host);
        assert.deepEqual(standalone.header.children, [standalone.primaryRow]);
        standalone.dispose();
        assert.equal(host.children.length, 0);
    } finally {
        if (original === undefined) delete globalThis.document;
        else globalThis.document = original;
    }
});

test('source actions, pane tools and preview selector contribute to existing header rows', () => {
    const source = readFileSync('src/components/workspace/Viewer.tsx', 'utf8');
    const pane = readFileSync('src/components/viewer/ResizableViewports.tsx', 'utf8');
    const host = readFileSync('src/components/viewer/ViewportHost.tsx', 'utf8');
    const preview = readFileSync('src/components/samples/SamplePreview.tsx', 'utf8');
    assert.match(
        source,
        /<HeaderActions\s+className="header-actions source-actions"[\s\S]*?>[\s\S]*?\{actions\}\s*<div\s+className="explore-tool-slot"\s+data-header-role="edit"\s+ref=\{toolbarRef\} \/>\s*<IconButton\s+icon="viewer-tools"[\s\S]*?onClick=\{onConfigure\}\s*\/>\s*\{displayOptions\}\s*<div\s+className="source-close-slot"\s+data-header-role="close"\s+ref=\{headerCloseRef\}\s*\/>\s*<\/HeaderActions>\s*<FullscreenButton/,
    );
    assert.match(
        pane,
        /<HeaderActions\s+className="header-actions viewport-pane-utilities">[\s\S]*?\{headerTools\}[\s\S]*data-viewport-header-tools[\s\S]*<FullscreenButton\s+target=\{ref\}/,
    );
    assert.match(
        pane,
        /<ViewportHeaderContext.Provider\s+value=\{composition\?\.participant \? false : header\}>/,
    );
    assert.match(pane, /!composition\?\.participant && contextualToolsRef/);
    const header = readFileSync('src/components/viewer/ViewportHeader.tsx', 'utf8');
    assert.match(header, /if \(header === false\) return null/);
    assert.match(host, /headerTools=\{[\s\S]*?primaryToolbar\s*\}/);
    assert.match(preview, /<ViewportHeaderControl>\s*<IconButton/);
    assert.doesNotMatch(preview, /·\s*Change viewer/);
});

test('live resource search uses the header without disabling typing during discovery', () => {
    const capture = readFileSync('src/components/viewer/LiveCapture.tsx', 'utf8');
    const pager = readFileSync('src/components/resources/ProjectResourcePager.tsx', 'utf8');
    const viewer = readFileSync('src/components/workspace/Viewer.tsx', 'utf8');
    const annotations = readFileSync('src/components/viewer/ViewerAnnotations.tsx', 'utf8');
    const explore = readFileSync('src/components/workspace/ExplorePage.tsx', 'utf8');
    assert.match(capture, /createPortal\(resourceSearch, slots\.toolbar\)/);
    assert.match(
        capture,
        /disabled=\{recording \|\| previewing \|\| starting\}\s*loading=\{discoveringAssets\}/,
    );
    assert.match(
        capture,
        /hasBrowsableAssets \|\| modelAssets\.length > 0 \|\| assetQuery \|\| assetCursor/,
    );
    assert.match(
        capture,
        /if \(!assetQuery\.trim\(\) && !assetCursor\)\s+setHasBrowsableAssets\(items\.length > 0\)/,
    );
    assert.match(pager, /<input[\s\S]*?disabled=\{disabled\}/);
    assert.match(pager, /disabled=\{disabled \|\| loading \|\| !pager\.next\}/);
    assert.equal([...viewer.matchAll(/icon="viewer-tools"/g)].length, 1);
    assert.doesNotMatch(annotations, /icon="viewer-tools"/);
    assert.doesNotMatch(explore, /icon="viewer-tools"/);
    assert.match(explore, /menuActions=\{liveOpen \? undefined : menu\}/);
    assert.match(
        viewer,
        /overflowId=\{renderer\?\.menu \|\| menuActions \? 'sourceMenu' : undefined\}/,
    );
});
