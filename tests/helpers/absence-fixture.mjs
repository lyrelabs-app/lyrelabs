// tests/helpers/absence-fixture.mjs
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));

/** Exercise the composed sources in isolation, without reusing compiled modules or bundles. */
export function absenceFixture(label) {
    const target = mkdtempSync(join(tmpdir(), `lyrelabs-${label}-absence-`));
    const dispose = () => rmSync(target, { recursive: true, force: true });
    const run = (args, env = {}) =>
        execFileSync(process.execPath, args, {
            cwd: target,
            stdio: 'inherit',
            env: { ...process.env, ...env },
        });
    try {
        mkdirSync(join(target, 'app'));
        for (const path of [
            'src',
            'packages',
            'scripts',
            'assets',
            'LICENSE',
            'licenses',
            'models',
            'tests',
            'package.json',
            'defaults.ts',
            'app-config.json',
            'composition.json',
            'downloads.json',
            'tsconfig.core.json',
            'tsconfig.json',
            'app/index.html',
            'app/manifest.webmanifest',
            'app/manifest.json',
            'app/popup.html',
        ]) {
            const source = join(root, path);
            if (existsSync(source)) cpSync(source, join(target, path), { recursive: true });
        }
        // These are read-only inputs. Removing a fixture only unlinks the junctions.
        for (const name of ['node_modules', 'examples']) {
            symlinkSync(join(root, name), join(target, name), 'junction');
        }
        const compile = () => {
            for (const task of [
                'generate-configs',
                'generate-recipes',
                'generate-plugins',
                'themes',
                'generate-authoring-contracts',
            ])
                run([`scripts/generate/${task}.mjs`]);
            run(['node_modules/typescript/bin/tsc', '-p', 'tsconfig.core.json']);
        };
        return { target, run, compile, dispose };
    } catch (error) {
        dispose();
        throw error;
    }
}
