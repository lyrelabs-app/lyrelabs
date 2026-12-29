// tests/contracts/platform/local-module-exports.test.mjs
import assert from 'node:assert/strict';
import { relative } from 'node:path';
import { test } from 'node:test';
import ts from 'typescript';

import {
    environmentPath,
    isEnvironmentSourcePath,
} from '../../../app/src/recipes/packages/lyrelabs.environment-composition/definition.js';

test('environment source discovery matches only the canonical root definition', () => {
    assert.equal(isEnvironmentSourcePath(environmentPath), true);
    for (const path of [
        'nested/environment.simulation.json',
        'other.simulation.json',
        'index.html',
        'environment.simulation.json.bak',
        '',
    ]) {
        assert.equal(isEnvironmentSourcePath(path), false, path);
    }
});

test('local named imports and re-exports match the declared module exports', () => {
    const config = ts.readConfigFile('tsconfig.json', ts.sys.readFile);
    assert.equal(config.error, undefined);
    const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, process.cwd());
    assert.equal(parsed.errors.length, 0);
    const program = ts.createProgram(parsed.fileNames, { ...parsed.options, noEmit: true });
    const checker = program.getTypeChecker();
    const failures = [];
    let count = 0;
    for (const source of program.getSourceFiles()) {
        if (source.isDeclarationFile || source.fileName.includes('/node_modules/')) continue;
        for (const statement of source.statements) {
            if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) continue;
            const specifier = statement.moduleSpecifier;
            if (!specifier || !ts.isStringLiteral(specifier) || !specifier.text.startsWith('.'))
                continue;
            const bindings = ts.isImportDeclaration(statement)
                ? statement.importClause?.namedBindings
                : statement.exportClause;
            if (!bindings || (!ts.isNamedImports(bindings) && !ts.isNamedExports(bindings)))
                continue;
            const module = checker.getSymbolAtLocation(specifier);
            if (!module) continue;
            const names = new Set(checker.getExportsOfModule(module).map((symbol) => symbol.name));
            for (const binding of bindings.elements) {
                const name = (binding.propertyName ?? binding.name).text;
                count++;
                if (!names.has(name))
                    failures.push(
                        `${relative(process.cwd(), source.fileName)}: ${name} from ${specifier.text}`,
                    );
            }
        }
    }
    assert.ok(count > 1000, 'Expected to inspect application and plugin sources');
    assert.deepEqual(failures, []);
});
