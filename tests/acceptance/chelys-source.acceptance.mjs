// tests/acceptance/chelys-source.acceptance.mjs
import assert from 'node:assert/strict';
import { readdir, readFile, realpath } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

import { matchesRequirement, registryFrom } from '../../src/types/chelys-control.ts';
import {
    accountRecipes,
    ENDPOINT_PREFERENCES,
    ENDPOINT_PREFIX,
    normalizeServiceConfig,
} from '../../src/types/service-config.ts';

const [chelysArg, recipesArg] = process.argv.slice(2);
if (!chelysArg || !recipesArg) throw Error('Supply Chelys and recipes source directories');
const chelys = await realpath(chelysArg);
const recipes = await realpath(recipesArg);
const checkout = pathToFileURL(`${chelys}/`).href;
const source = new URL('src/', checkout).href;

const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
        if (context.parentURL?.startsWith(checkout) && /^\.\.?\//.test(specifier)) {
            try {
                return nextResolve(specifier, context);
            } catch (error) {
                if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
                return nextResolve(`${specifier}.ts`, context);
            }
        }
        return nextResolve(specifier, context);
    },
});
const { endpointDescriptor, readEndpointTransport } = await import(
    new URL('plugins/endpoint/shared.ts', source).href
);
const { resolveRecipe } = await import(new URL('plugin-host/variableResolution.ts', source).href);
const { dockerVolumeArgs } = await import(new URL('plugin-host/dockerVolumes.ts', source).href);
hooks.deregister();
const json = async (path) => JSON.parse(await readFile(path, 'utf8'));
const instance = '12345678-1234-4321-8123-123456789abc';
const catalogue = await json(join(recipes, 'api', 'recipes.json'));
const entries = catalogue.categories.flatMap((category) => category.recipes);
const registry = registryFrom(entries);
const recipesDir = join(recipes, 'recipes');
const manifests = [];
for (const appEnt of await readdir(recipesDir, { withFileTypes: true })) {
    if (!appEnt.isDirectory()) continue;
    const endpoints = join(recipesDir, appEnt.name, 'endpoint');
    let ids;
    try {
        ids = await readdir(endpoints, { withFileTypes: true });
    } catch {
        continue;
    }
    for (const id of ids) {
        if (!id.isDirectory()) continue;
        for (const version of await readdir(join(endpoints, id.name), { withFileTypes: true })) {
            if (!version.isDirectory()) continue;
            manifests.push(await json(join(endpoints, id.name, version.name, 'recipe.json')));
        }
    }
}
assert.ok(manifests.length, 'No endpoint manifests found');
for (const manifest of manifests) {
    test(`${manifest.id}@${manifest.version}: Chelys advertisement → app service`, () => {
        const recipe = resolveRecipe(manifest);
        assert.equal(recipe.typeConfig.transportUrl.includes('${'), false);
        const descriptor = endpointDescriptor(recipe, instance);
        const key = ENDPOINT_PREFIX + descriptor.id;
        assert.equal(descriptor.id, `${instance}.${manifest.id}`);
        assert.equal(descriptor.transportConfig.type, recipe.typeConfig.transportType);
        assert.equal(descriptor.protocol, recipe.typeConfig.protocol);
        assert.deepEqual(descriptor.providers, recipe.typeConfig.providers);
        if (descriptor.transportConfig.type === 'webrtc')
            assert.equal(Object.hasOwn(descriptor.transportConfig, 'url'), false);
        const [service] = accountRecipes({ [key]: descriptor });
        assert.ok(service);
        assert.equal(service.id, descriptor.id);
        assert.equal(service.instanceId, instance);
        assert.equal(service.recipeId, manifest.id);
        assert.equal(service.managed, true);
        assert.equal(service.enabled, true);
        const requirement = { protocol: descriptor.protocol, providers: descriptor.providers };
        assert.equal(matchesRequirement(service, requirement), true);
        // Chelys lists each ID once. Historical versions have their own
        // manifest URLs and can advertise fewer capabilities than the default.
        const entry = registry.find((r) => r.id === manifest.id);
        const published = entries
            .find((r) => r.id === manifest.id)
            ?.versions.find((v) => v.version === manifest.version);
        assert.ok(entry && published, 'Missing exact catalogue version');
        assert.ok(
            published.manifestUrl.endsWith(
                `/endpoint/${manifest.id}/${manifest.version}/recipe.json`,
            ),
        );
        if (entry.version === manifest.version) {
            assert.equal(entry.manifestUrl, published.manifestUrl);
            assert.equal(matchesRequirement(entry, requirement), true);
        }
        assert.equal(matchesRequirement(service, { protocol: 'unavailable/1' }), false);
        assert.deepEqual(accountRecipes({ [`${key}.wrong`]: descriptor }), []);
        assert.deepEqual(
            accountRecipes({ [key]: descriptor, [ENDPOINT_PREFERENCES]: [service.id] }),
            [],
        );
        assert.equal(
            accountRecipes({ [key]: descriptor, [ENDPOINT_PREFERENCES]: [service.id] }, true)[0]
                .enabled,
            false,
        );
    });
}

test('Chelys descriptor rejects credential-bearing and non-WebSocket upstream URLs', () => {
    const base = manifests[0];
    for (const transportUrl of [
        'ws://user:secret@127.0.0.1:1234',
        'ws://127.0.0.1:1234?token=secret',
        'ws://127.0.0.1:1234#fragment',
        'http://127.0.0.1:1234',
    ]) {
        const recipe = { ...base, typeConfig: { ...base.typeConfig, transportUrl } };
        assert.equal(readEndpointTransport(recipe, instance), null);
        assert.throws(() => endpointDescriptor(recipe, instance), /credential-free/);
    }
});

test('explicit independent WebRTC and WebSocket descriptors retain their connection identity', () => {
    const base = manifests[0];
    for (const typeConfig of [
        {
            ...base.typeConfig,
            transportType: 'webrtc',
            transportUrl: 'ws://127.0.0.1:1234',
            transportRoomId: 'operator-configured-execution-room',
            signalingServers: ['wss://signaling.example.invalid'],
        },
        {
            ...base.typeConfig,
            transportType: 'websocket',
            transportUrl: 'wss://execution.example.invalid/ws',
        },
    ]) {
        const descriptor = endpointDescriptor({ ...base, typeConfig }, instance);
        const normalized = normalizeServiceConfig({ ...descriptor, kind: 'service' }, 'service');
        assert.equal(normalized.id, descriptor.id);
        assert.equal(normalized.protocol, descriptor.protocol);
        assert.deepEqual(normalized.transportConfig, descriptor.transportConfig);
    }
});

test('development persistence uses the Chelys-managed named volume, not a host bind mount', () => {
    const manifest = manifests.find((item) => item.id === 'lyrelabs-development');
    const mode = resolveRecipe(manifest).modes.find((item) => item.kind === 'docker');
    assert.deepEqual(dockerVolumeArgs(manifest.id, mode.volumes), [
        '--volume',
        'chelys-lyrelabs-development-state:/var/lib/lyrelabs-development',
        '--volume',
        'chelys-lyrelabs-development-environments:/var/lib/lyrelabs-environments',
    ]);
    assert.equal(mode.runArgs.includes('--volume'), false);
    assert.equal(mode.runArgs.includes('--privileged'), false);
    assert.ok(mode.runArgs.includes('--read-only'));
    assert.ok(mode.runArgs.includes('--cap-drop=ALL'));
    assert.ok(mode.runArgs.includes('--security-opt=no-new-privileges'));
    assert.equal(resolveRecipe(manifest).env.LYRELABS_TRUSTED_TASKS, 'false');
});
