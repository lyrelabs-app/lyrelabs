// tests/browser/workspace/view-presentation-capture.browser.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

import { withChromiumPage } from '../../helpers/browser-cdp.mjs';

const code = ts.transpileModule(
    readFileSync('src/components/viewer/viewer-presentation-capture.ts', 'utf8'),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
).outputText;
await withChromiumPage(async (page) => {
    await page.document(
        '<!doctype html><style>.viewer-media{position:relative;width:100px;height:100px}.viewer-media img,.viewer-overlay{position:absolute;inset:0;width:100%;height:100%}.region{fill:none;stroke:rgb(0,255,0);stroke-width:2px}</style><div id="host"><div class="chat-sample-presentation"><div class="viewer-media"><img alt="test.png"><svg class="viewer-overlay" viewBox="0 0 100 100"><rect class="region" x="10" y="10" width="80" height="80"/></svg></div></div></div>',
    );
    const result = await page.evaluate(`(async()=>{
        const exports={}; (function(exports){${code}\n})(exports);
        const source=document.createElement('canvas');source.width=100;source.height=100;
        const ctx=source.getContext('2d');ctx.fillStyle='rgb(30,30,30)';ctx.fillRect(0,0,100,100);
        const image=document.querySelector('img');image.src=source.toDataURL();await image.decode();
        const host=document.querySelector('#host');
        const snapshot=async()=>{
            const asset=await exports.captureViewerPresentation(host,'test.png',AbortSignal.timeout(3000));
            const bitmap=await createImageBitmap(asset.blob);
            const canvas=document.createElement('canvas');canvas.width=bitmap.width;canvas.height=bitmap.height;
            const draw=canvas.getContext('2d');draw.drawImage(bitmap,0,0);
            const pixel=x=>Array.from(draw.getImageData(x*4,200,1,1).data);
            return {old:pixel(10),small:pixel(30),center:pixel(50),mime:asset.mime};
        };
        const first=await snapshot();const rect=document.querySelector('rect');rect.setAttribute('x','30');rect.setAttribute('y','30');rect.setAttribute('width','40');rect.setAttribute('height','40');
        return {first,second:await snapshot()};
    })()`);
    const green = (p) => p[1] > 200 && p[0] < 60;
    assert(green(result.first.old), JSON.stringify(result));
    assert(!green(result.first.small));
    assert(!green(result.second.old));
    assert(green(result.second.small));
    assert.deepEqual(result.second.center, [30, 30, 30, 255]);
    assert.equal(result.second.mime, 'image/png');
    console.log('Rendered preview reflects changed overlay pixels.');
});
