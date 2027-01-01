// scripts/apps.mjs
import { execFileSync } from 'node:child_process';
import {
    copyFileSync,
    cpSync,
    existsSync,
    linkSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    renameSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { publishReadme, readmeShots } from './readme.mjs';
import { shareAssets } from './share-assets.mjs';

const host = resolve(import.meta.dirname, '..');
const checkout = resolve(host, '..');
const cli = fileURLToPath(import.meta.resolve('@lyrelabs/core/cli'));
const { configModule } = await import(
    new URL('../scripts/cli/paths.mjs', import.meta.resolve('@lyrelabs/core/cli'))
);
const [task, ...args] = process.argv.slice(2);
const { values, tokens } = parseArgs({
    args,
    strict: false,
    tokens: true,
    options: {
        'from-media': { type: 'string' },
        app: { type: 'string', multiple: true },
        'list-apps': { type: 'boolean' },
        'without-media': { type: 'boolean' },
        language: { type: 'string' },
        origin: { type: 'string' },
    },
});
const pass = [...args];
for (const token of tokens.reverse()) {
    if (
        token.kind === 'option' &&
        ['origin', 'app', 'list-apps', 'from-media', 'without-media'].includes(token.name)
    )
        pass.splice(token.index, token.value && !token.inlineValue ? 2 : 1);
}
const read = (path) => JSON.parse(readFileSync(path, 'utf8'));
const catalogue = read(join(host, 'lyrelabs.packs.json'));
const roots = [host, ...catalogue.packs.map((pack) => resolve(host, pack.localOverride))];
if (task.startsWith('capture:')) roots.push(join(checkout, 'core'));
const profiles = new Map();
for (const root of roots) {
    const file = join(root, 'lyrelabs.app.ts');
    if (!existsSync(file)) {
        if (!existsSync(join(root, 'lyrelabs.pack.ts')))
            throw Error(`Missing pack checkout ${root}`);
        continue;
    }
    const config = await configModule(file);
    if (!/^[a-z][\w-]*$/.test(config.id) || profiles.has(config.id))
        throw Error(`Invalid or duplicate application ${config.id}`);
    profiles.set(config.id, { root, config });
}
if (values['without-media'] && task.startsWith('capture:'))
    throw Error('Use --without-media only for web and documentation builds.');
const selected = new Set(values.app ?? profiles.keys());
for (const id of selected) if (!profiles.has(id)) throw Error(`Unknown application ${id}`);
if (values['list-apps']) {
    console.log([...selected].join('\n'));
    process.exit(0);
}
const site = resolve(process.env.LYRELABS_DOCS_SITE ?? join(checkout, 'lyrelabs.github.io'));
const target = join(host, 'dist/site');
const cache = join(host, '.lyrelabs');
mkdirSync(cache, { recursive: true });
function publish(source, destination) {
    mkdirSync(dirname(destination), { recursive: true });
    rmSync(destination, { recursive: true, force: true });
    renameSync(source, destination);
}
function stage(root, folder, dependencies, exclude = []) {
    const omit = new Set([
        '.git',
        '.github',
        'showcase',
        '.lyrelabs',
        'build-assets',
        'dist',
        'node_modules',
        '.cache',
        ...exclude,
    ]);
    mkdirSync(folder, { recursive: true });
    for (const name of readdirSync(root)) {
        if (!omit.has(name)) cpSync(join(root, name), join(folder, name), { recursive: true });
    }
    symlinkSync(dependencies, join(folder, 'node_modules'), 'junction');
}

function stageDocs(tmp, id, combined, capture) {
    const dir = join(tmp, 'site');
    stage(site, dir, join(site, 'node_modules'), [
        'build',
        'build-home',
        'static',
        '.docusaurus',
        '.synced-docs',
        '.capture-profiles',
        ...readdirSync(site).filter(
            (name) => name.startsWith('.capture-') || name.startsWith('.video-capture-'),
        ),
    ]);
    mkdirSync(join(dir, 'static'));
    for (const name of ['vendor', 'img'])
        cpSync(join(site, 'static', name), join(dir, 'static', name), { recursive: true });
    // Framing and capture checksums live outside the public media directory.
    const profiles = join(site, '.capture-profiles');
    if (capture) mkdirSync(profiles, { recursive: true });
    if (existsSync(profiles)) symlinkSync(profiles, join(dir, '.capture-profiles'), 'junction');
    if (capture) {
        const media = join(site, 'static/media');
        mkdirSync(media, { recursive: true });
        symlinkSync(media, join(dir, 'static/media'), 'junction');
    } else if (!values['without-media']) {
        const paths = combined ? ['screenshots', 'walkthroughs'] : [`apps/${id}`];
        for (const name of paths) {
            const base = join('static/media', name);
            if (!existsSync(join(site, base))) continue;
            for (const entry of readdirSync(join(site, base), {
                recursive: true,
                withFileTypes: true,
            })) {
                if (!entry.isFile()) continue;
                const path = join(entry.parentPath, entry.name);
                const dest = join(dir, path.slice(site.length));
                mkdirSync(dirname(dest), { recursive: true });
                try {
                    linkSync(path, dest);
                } catch (e) {
                    if (e.code !== 'EXDEV') throw e;
                    copyFileSync(path, dest);
                }
            }
        }
    }
    return dir;
}
// Use the installed toolchain in an isolated application root. Each CLI invocation
// still resolves its own packs, recipes, accounts, examples and capture settings.
for (const id of selected) {
    console.log(`Building ${id} · ${task}`);
    const { root, config } = profiles.get(id);
    const origin = new URL(values.origin ?? config.siteUrl);
    if (!['https:', 'http:'].includes(origin.protocol) || origin.href !== `${origin.origin}/`)
        throw Error('Choose an HTTP or HTTPS origin');
    config.siteUrl = origin.origin;
    const figures = task === 'capture:readme' ? readmeShots(checkout, id) : [];
    const themes = config.defaultTheme.system;
    const language = values.language?.split(',')[0] ?? config.capture?.languages?.[0] ?? 'en';
    if (task === 'capture:readme' && !/^[a-zA-Z0-9-]{2,35}$/.test(language))
        throw Error('Invalid showcase language');
    if (task === 'capture:readme' && values['from-media']) {
        publishReadme(resolve(values['from-media']), id, figures, themes, language);
        continue;
    }
    const tmp = mkdtempSync(join(cache, 'apps-'));
    try {
        const cwd = join(tmp, id);
        stage(root, cwd, join(host, 'node_modules'));
        for (const dir of new Set([
            ...roots,
            resolve(host, catalogue.examples.localOverride),
            join(checkout, 'core'),
            join(checkout, 'chelys-recipes'),
        ])) {
            if (dir !== root && existsSync(dir))
                symlinkSync(dir, join(tmp, basename(dir)), 'junction');
        }
        const base = `/docs/${id}/`;
        const docs =
            task === 'build:full'
                ? site
                : stageDocs(tmp, id, root === host, task.startsWith('capture:'));
        if (task !== 'build:full') {
            copyFileSync(
                join(root, config.branding.assetsDir, config.branding.icons.faviconSvg),
                join(docs, 'static/img/application.svg'),
            );
        }
        const env = {
            ...process.env,
            // Every suite build uses a fresh staging path. Its webpack cache cannot be reused.
            DOCUSAURUS_NO_PERSISTENT_CACHE: '1',
            LYRELABS_DOCS_URL: origin.origin,
            LYRELABS_DOCS_BASE_URL: base,
            LYRELABS_APP_URL: new URL(`/${id}/`, origin).href,
            LYRELABS_DOCS_TITLE: config.title,
            LYRELABS_DOCS_EXTENSION: String(!!config.buildExtension),
            LYRELABS_DOCS_ICON: 'img/application.svg',
            LYRELABS_DOCS_TINT_LOGO: String(!!config.branding.tintLogo),
            LYRELABS_DOCS_TAGLINE: config.tagline,
            LYRELABS_DOCS_SITE: docs,
            LYRELABS_DOCS_RUNTIME_ROOT: join(target, id),
            LYRELABS_DOCS_SHARED_RUNTIME: '1',
            LYRELABS_CAPTURE_OUTPUT: values['without-media']
                ? join(tmp, 'empty')
                : join(root, '.lyrelabs/captures'),
        };
        if (task === 'docs:build' && !existsSync(join(target, id, 'src/embed/docs-api.js')))
            throw Error(`Build ${id} with build:full:apps before generating its documentation`);
        if (task === 'docs:build') {
            const { templates } = read(join(target, id, 'examples/projects/index.json'));
            env.LYRELABS_CAPTURE_PROJECTS = JSON.stringify(templates.map(({ id }) => id));
        }
        config.branding.docs = [{ label: 'Documentation', href: new URL(base, origin).href }];
        writeFileSync(join(cwd, 'lyrelabs.app.ts'), `export default ${JSON.stringify(config)};\n`);
        const run = (...argv) =>
            execFileSync(process.execPath, [cli, ...argv, '--local'], {
                cwd,
                env,
                stdio: 'inherit',
            });
        if (task === 'build:full') {
            // The isolated workspace is removed after publication.
            run('build', ...(pass.includes('--web-only') ? ['--move-staging'] : []), ...pass);
            publish(join(cwd, 'dist/web'), join(target, id));
            const archives = join(cwd, 'dist/project-assets');
            if (existsSync(archives))
                cpSync(archives, join(host, 'dist/project-assets'), {
                    recursive: true,
                    force: false,
                });
            for (const name of ['extension', 'packaging']) {
                const dir = join(cwd, 'dist', name);
                if (existsSync(dir)) publish(dir, join(host, 'dist/apps', id, name));
            }
        } else if (task === 'capture:readme') {
            const shots = [...new Set(figures.map(({ shot }) => shot))].flatMap((shot) => [
                '--only',
                shot,
            ]);
            run(
                'run',
                'capture:docs:screenshots',
                '--theme',
                'both',
                ...(values.language ? [] : ['--language', language]),
                ...shots,
                ...pass,
            );
            publishReadme(join(site, 'static/media'), id, figures, themes, language);
        } else if (task === 'capture:all') {
            run('run', 'capture:all', ...pass);
        } else if (task === 'docs:build') {
            run('run', 'docs:build', ...pass);
            publish(join(docs, 'build'), join(target, 'docs', id));
            if (root === host) {
                const apps = [...profiles]
                    .filter(
                        ([key, app]) =>
                            app.root !== host && existsSync(join(target, key, 'index.html')),
                    )
                    .map(
                        ([
                            id,
                            {
                                config: { title, tagline },
                            },
                        ]) => ({ id, title, tagline }),
                    );
                execFileSync(
                    process.execPath,
                    [
                        join(docs, 'node_modules/@docusaurus/core/bin/docusaurus.mjs'),
                        'build',
                        '--config',
                        join(docs, 'docusaurus.home.ts'),
                        '--out-dir',
                        'build-home',
                    ],
                    {
                        cwd: docs,
                        env: {
                            ...env,
                            LYRELABS_SITE_APPS: JSON.stringify(apps),
                            LYRELABS_SITE_SPLASH: config.branding.splash
                                ? readFileSync(resolve(root, config.branding.splash), 'utf8')
                                : '',
                            LYRELABS_EXAMPLES_ROOT: resolve(host, catalogue.examples.localOverride),
                        },
                        stdio: 'inherit',
                    },
                );
                for (const entry of [
                    'index.html',
                    'assets',
                    'sitemap.xml',
                    'robots.txt',
                    'contact',
                    'privacy',
                    '404.html',
                    'blog',
                    ...readdirSync(join(docs, 'public')),
                ])
                    publish(join(docs, 'build-home', entry), join(target, entry));
            }
        } else throw Error('Unknown suite task');
    } finally {
        rmSync(tmp, { recursive: true, force: true });
    }
}

if (!task.startsWith('capture:')) {
    const packages = join(host, 'dist/apps');
    const { linked, saved } = await shareAssets(
        target,
        ...(existsSync(packages) ? [packages] : []),
    );
    console.log(`Shared ${linked} release files (${(saved / 1048576).toFixed(1)} MiB).`);
}
