// tests/integration/workspace/live-surfaces.test.mjs

import assert from 'node:assert/strict';
import test from 'node:test';

import { LiveSurfaceRegistry } from '../../../app/src/workspace/live-surfaces.js';

const scope = { userId: 'a', projectId: 'p' };
const sample = {};
function setup() {
    const registry = new LiveSurfaceRegistry();
    const moves = [];
    const remove = registry.register({
        id: 'explore',
        label: 'Explore',
        scope,
        audiences: ['project', 'session'],
        sessionIdentity: sample,
        move: (host) => moves.push(host),
    });
    return { registry, moves, remove };
}
test('project and exact session boundaries control live view discovery', () => {
    const { registry } = setup();
    registry.registerTarget('project', { scope, audience: 'project' });
    registry.registerTarget('same', { scope, audience: 'session', identity: sample });
    registry.registerTarget('other', { scope, audience: 'session', identity: {} });
    registry.registerTarget('account', { scope: { ...scope, userId: 'b' }, audience: 'project' });
    registry.registerTarget('project2', {
        scope: { ...scope, projectId: 'q' },
        audience: 'project',
    });
    assert.equal(registry.available('project').length, 1);
    assert.equal(registry.available('same').length, 1);
    for (const key of ['other', 'account', 'project2']) {
        assert.deepEqual(registry.available(key), []);
        assert.throws(() => registry.open(key, 'explore'), /unavailable/);
    }
});
test('exclusive lease moves one host and returns it on target disposal', () => {
    const { registry, moves } = setup();
    const close = registry.registerTarget('project', { scope, audience: 'project' });
    registry.registerTarget('same', { scope, audience: 'session', identity: sample });
    registry.open('project', 'explore');
    assert.throws(() => registry.open('same', 'explore'));
    const host = {};
    const detach = registry.attach('project', 'explore', host);
    assert.equal(registry.hosted('explore'), true);
    close();
    detach();
    assert.deepEqual(moves, [host, undefined]);
    assert.equal(registry.hosted('explore'), false);
    assert.equal(registry.available('same').length, 1);
});
test('owner removal invalidates its lease and stale detach cannot affect a replacement', () => {
    const { registry, moves, remove } = setup();
    registry.registerTarget('project', { scope, audience: 'project' });
    registry.open('project', 'explore');
    const detach = registry.attach('project', 'explore', {});
    remove();
    assert.equal(registry.windows('project').length, 0);
    const replacement = [];
    registry.register({
        id: 'explore',
        label: 'Explore',
        scope,
        audiences: ['project'],
        move: (host) => replacement.push(host),
    });
    registry.open('project', 'explore');
    const next = {};
    registry.attach('project', 'explore', next);
    detach();
    assert.deepEqual(replacement, [next]);
    assert.equal(moves.length, 2);
});
test('unmounted presenters are discovered and mounted once without page navigation', async () => {
    const registry = new LiveSurfaceRegistry();
    registry.registerTarget('project', { scope, audience: 'project' });
    registry.registerTarget('session', { scope, audience: 'session', identity: sample });
    let mounts = 0;
    registry.registerOffer({
        id: 'ide',
        label: 'IDE',
        scope,
        audiences: ['project'],
        mount() {
            mounts++;
            queueMicrotask(() =>
                registry.register({
                    id: 'ide',
                    label: 'IDE',
                    scope,
                    audiences: ['project'],
                    move() {},
                }),
            );
        },
    });
    assert.equal(registry.available('project')[0].id, 'ide');
    assert.deepEqual(registry.available('session'), []);
    await registry.requestOpen('project', 'ide');
    assert.equal(mounts, 1);
    assert.equal(registry.windows('project')[0].id, 'ide');
    await registry.requestOpen('project', 'ide');
    assert.equal(mounts, 1);
});
test('lazy view request is cancelled when its owner or target disappears', async () => {
    const registry = new LiveSurfaceRegistry();
    const close = registry.registerTarget('project', { scope, audience: 'project' });
    const remove = registry.registerOffer({
        id: 'ide',
        label: 'IDE',
        scope,
        audiences: ['project'],
        mount() {},
    });
    let pending = registry.requestOpen('project', 'ide');
    close();
    await assert.rejects(pending, /unavailable/);
    registry.registerTarget('project', { scope, audience: 'project' });
    pending = registry.requestOpen('project', 'ide');
    remove();
    await assert.rejects(pending, /unavailable/);
    assert.deepEqual(registry.windows('project'), []);
});
test('resource requests use the owner selector and wait for the matching presentation', async () => {
    const registry = new LiveSurfaceRegistry();
    registry.registerTarget('project', { scope, audience: 'project' });
    registry.registerTarget('session', { scope, audience: 'session', identity: sample });
    let selected = null,
        moved = false;
    const old = registry.register({
        id: 'flows',
        label: 'Flow editor',
        scope,
        audiences: ['project'],
        resourceKey: 'old',
        move() {
            assert.fail('Wrong presenter');
        },
    });
    registry.registerSelector({
        id: 'flows',
        label: 'Flow editor',
        scope,
        audiences: ['project'],
        resourceArgs: '{id}',
        async select(resource) {
            selected = resource.id;
            queueMicrotask(() => {
                old();
                registry.register({
                    id: 'flows',
                    label: 'Flow editor',
                    scope,
                    audiences: ['project'],
                    resourceKey: selected,
                    move() {
                        moved = true;
                    },
                });
            });
            return { resourceKey: selected };
        },
    });
    assert.equal(registry.available('project')[0].resourceArgs, '{id}');
    await assert.rejects(
        registry.requestOpen('session', 'flows', undefined, { id: 'new' }),
        /unavailable/,
    );
    await registry.requestOpen('project', 'flows', undefined, { id: 'new' });
    registry.attach('project', 'flows', {});
    assert.equal(selected, 'new');
    assert.equal(moved, true);
});
test('resource selection is cancelled when its owner is disabled', async () => {
    const registry = new LiveSurfaceRegistry();
    registry.registerTarget('project', { scope, audience: 'project' });
    const remove = registry.registerSelector({
        id: 'ide',
        label: 'IDE',
        scope,
        audiences: ['project'],
        resourceArgs: '{path}',
        async select(_, signal) {
            await new Promise((_, reject) =>
                signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
            );
        },
    });
    assert.equal(registry.available('project')[0].requiresResource, true);
    await assert.rejects(registry.requestOpen('project', 'ide'), /unavailable/);
    const pending = registry.requestOpen('project', 'ide', undefined, { path: 'file.py' });
    await Promise.resolve();
    remove();
    await assert.rejects(pending, /unavailable/);
});
test('changing the presentation selection retains a project lease but invalidates a sample lease', () => {
    const { registry, moves } = setup();
    registry.registerTarget('project', { scope, audience: 'project' });
    registry.registerTarget('session', { scope, audience: 'session', identity: sample });
    registry.open('project', 'explore');
    registry.attach('project', 'explore', {});
    registry.updateSurface('explore', scope, { sessionIdentity: sample, resourceKey: 'new' });
    assert.equal(registry.hosted('explore'), true);
    registry.close('project', 'explore');
    registry.open('session', 'explore');
    registry.attach('session', 'explore', {});
    registry.updateSurface('explore', scope, { sessionIdentity: {} });
    assert.equal(registry.hosted('explore'), false);
    assert.equal(registry.available('session').length, 0);
    assert.equal(moves.length, 4);
});

test('owner navigation cards defer execution until followed and disappear with their chat', async () => {
    const registry = new LiveSurfaceRegistry();
    const close = registry.registerTarget('project', { scope, audience: 'project' });
    registry.registerTarget('other', {
        scope: { ...scope, projectId: 'other' },
        audience: 'project',
    });
    let opened = 0;
    registry.offerNavigation('project', {
        page: 'ide',
        label: 'Open file',
        detail: 'example.py:12',
        open() {
            opened++;
        },
    });
    assert.equal(opened, 0);
    assert.deepEqual(registry.navigation('other'), []);
    const [link] = registry.navigation('project');
    await registry.followNavigation('project', link.id);
    assert.equal(opened, 1);
    close();
    await assert.rejects(registry.followNavigation('project', link.id), /unavailable/);
});

test('owner selection waits for the requested revision and capture uses the attached presentation', async () => {
    const registry = new LiveSurfaceRegistry();
    registry.registerTarget('project', { scope, audience: 'project' });
    const host = {};
    let state = { value: 'old' };
    registry.register({
        id: 'view',
        label: 'View',
        scope,
        audiences: ['project'],
        resourceKey: 'item',
        revision: 'old',
        ready: true,
        move() {},
        inspect: () => state,
        async capture(destination) {
            assert.equal(destination, host);
            return { name: 'preview.png', mime: 'image/png', blob: new Blob([state.value]) };
        },
    });
    registry.registerSelector({
        id: 'view',
        label: 'View',
        scope,
        audiences: ['project'],
        resourceArgs: '{id}',
        async select() {
            return { resourceKey: 'item', revision: 'new' };
        },
    });
    let opened = false;
    const pending = registry.requestOpen('project', 'view', undefined, { id: 'item' }).then(() => {
        opened = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(opened, false);
    registry.updateSurface('view', scope, { resourceKey: 'item', revision: 'new', ready: false });
    await Promise.resolve();
    assert.equal(opened, false);
    state = { value: 'new' };
    registry.updateSurface('view', scope, { resourceKey: 'item', revision: 'new', ready: true });
    await pending;
    assert.equal(registry.inspect('project', 'view').revision, 'new');
    const captured = registry.capture('project', 'view', new AbortController().signal);
    registry.attach('project', 'view', host);
    const result = await captured;
    assert.equal(await result.input.blob.text(), 'new');
    assert.deepEqual(result.presentation.state, state);
    assert.equal(result.presentation.hosted, true);
});

test('capture cannot report a preview after its owner state changes', async () => {
    const registry = new LiveSurfaceRegistry();
    registry.registerTarget('project', { scope, audience: 'project' });
    let state = 1;
    registry.register({
        id: 'view',
        label: 'View',
        scope,
        audiences: ['project'],
        move() {},
        inspect: () => state,
        async capture() {
            state++;
            return { name: 'preview.png', mime: 'image/png', blob: new Blob(['old']) };
        },
    });
    registry.open('project', 'view');
    registry.attach('project', 'view', {});
    await assert.rejects(
        registry.capture('project', 'view', new AbortController().signal),
        /changed during capture/,
    );
});

test('owner presentation cards deduplicate and select the exact resource only on request', async () => {
    const registry = new LiveSurfaceRegistry();
    const release = registry.registerTarget('project', { scope, audience: 'project' });
    let selected,
        opened = 0;
    registry.register({ id: 'view', label: 'View', scope, audiences: ['project'], move() {} });
    registry.registerSelector({
        id: 'view',
        label: 'View',
        scope,
        audiences: ['project'],
        resourceArgs: '{id}',
        async select(resource) {
            selected = resource.id;
            registry.updateSurface('view', scope, { resourceKey: selected, ready: true });
            return { resourceKey: selected };
        },
    });
    for (const id of ['first', 'latest'])
        registry.offerNavigation('project', {
            page: 'tool',
            key: 'resource',
            label: 'Changed resource',
            view: { id: 'view', resource: { id } },
            open: () => {
                opened++;
            },
        });
    const links = registry.navigation('project');
    assert.equal(links.length, 1);
    assert(links[0].canShow && links[0].canOpen);
    assert.equal(selected, undefined);
    await registry.showNavigation('project', links[0].id);
    assert.equal(selected, 'latest');
    assert.equal(opened, 0);
    await registry.followNavigation('project', links[0].id);
    assert.equal(opened, 1);
    release();
    await assert.rejects(registry.showNavigation('project', links[0].id), /unavailable/);
});

test('deferred navigation rechecks availability before presenting or opening an old chat card', async () => {
    const registry = new LiveSurfaceRegistry();
    registry.registerTarget('project', { scope, audience: 'project' });
    let enabled = true;
    let opened = 0;
    registry.offerNavigation('project', {
        page: 'ide',
        label: 'Open file',
        available: () => enabled,
        open() {
            opened++;
        },
        view: { id: 'example' },
    });
    const [{ id }] = registry.navigation('project');
    enabled = false;
    assert.deepEqual(registry.navigation('project'), []);
    await assert.rejects(registry.showNavigation('project', id), /unavailable/);
    await assert.rejects(registry.followNavigation('project', id), /unavailable/);
    assert.equal(opened, 0);
    enabled = true;
    assert.equal(registry.navigation('project')[0].id, id);
    await registry.followNavigation('project', id);
    assert.equal(opened, 1);
});
