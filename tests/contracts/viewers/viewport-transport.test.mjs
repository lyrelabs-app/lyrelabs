// tests/contracts/viewers/viewport-transport.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

test('registered viewport transport state is delivered directly from the committed update effect', () => {
    const host = readFileSync('src/components/viewer/ViewportHost.tsx', 'utf8');
    assert.match(
        host,
        /useEffect\(\(\) => \{\s*instance\.current\?\.update\(latest\.current\);\s*\}, \[\s*state\.annotations,\s*state\.previewAnnotations,\s*state\.positionMs,\s*state\.sessionPositionMs,\s*state\.playing,/,
    );
});
