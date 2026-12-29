// tests/browser/examples/live-performance.browser.mjs
import assert from 'node:assert/strict';
import { openAsBlob } from 'node:fs';

import { readArchive } from '../../../app/src/projects/archive.js';
import { readProjectFileArchive } from '../../../app/src/projects/project-file-archive.js';
import { projectTree } from '../../../app/src/projects/project-files.js';
import { withModulePage } from '../../helpers/browser-page.mjs';

const files = await readArchive(
    await openAsBlob('examples/projects/athlete-starter/athlete-starter.zip'),
);
const [project] = JSON.parse(await files.get('projects.json').text());
const [history] = await readProjectFileArchive(
    files,
    `projects/${project.id}/lyrelabs/file-projects/`,
);
const tree = projectTree(history.snapshots[0]).files;
const urdf = tree.get('T12.urdf');
assert.ok(urdf);
const payload = Buffer.from(await urdf.arrayBuffer()).toString('base64');
const result = await withModulePage(
    '<!doctype html><div id="host" style="width:600px;height:400px;display:flex;flex-direction:column"></div>',
    async (page) => {
        await page.viewport(1100, 700);
        return page.evaluate(`(async()=>{
            const {registerNodes}=await import('/src/recipes/packages/lyrelabs.robot-urdf/nodes.js');
            const {mount}=await import('/src/recipes/packages/lyrelabs.robot-urdf/renderer.js');
            const blob=new Blob([Uint8Array.from(atob(${JSON.stringify(payload)}),c=>c.charCodeAt(0))]);
            let reads = 0;
            const read = blob.text.bind(blob);
            blob.text = () => { reads++; return read(); };
            const source = {name:'T12.urdf',mime:'application/xml',blob};
            let node;
            registerNodes({register(value){node=value;}});
            const signal = new AbortController();
            const outputs = [];
            for(let i=0;i<20;i++) {
                const result=await node.execute({asset:{type:'asset',value:source},coordinates:{type:'json.object',value:{'joint:KP1':i/100}}},node.defaults,signal.signal);
                outputs.push(result.pose.value.annotations[0].geometry.values);
            }
            const parseReads = reads;
            if(parseReads!==1 || outputs[19]['joint:KP1']!==0.19) throw Error('Repeated URDF parsing or coordinate change lost: '+parseReads);
            const ctx=CanvasRenderingContext2D.prototype;
            const clear=ctx.clearRect;
            let draws=0;
            ctx.clearRect=function(...args){draws++;return clear.apply(this,args);};
            const view=await mount(document.getElementById('host'),source,signal.signal);
            try {
                await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
                const state={annotations:[],positionMs:0,sourceVisible:true,annotationsVisible:true,previewParameters:outputs[0]};
                view.update(state);
                const baseline=draws;
                for(let i=0;i<20;i++) view.update({...state, positionMs:i*100, previewParameters:{...outputs[0]}});
                const unchanged=draws-baseline;
                view.update({...state,positionMs:2100,previewParameters:outputs[19]});
                const changed=draws-baseline-unchanged;
                if(unchanged!==0 || changed!==1) throw Error('Unexpected redraws: '+unchanged+' unchanged, '+changed+' changed');
                return {parseReads,poses:outputs.length,unchanged,changed};
            } finally { view.dispose();signal.abort();ctx.clearRect=clear; }
        })()`);
    },
);
assert.deepEqual(result, { parseReads: 1, poses: 20, unchanged: 0, changed: 1 });
console.log(
    'Actual ATHLETE URDF: 20 poses, one XML read; 20 unchanged updates, zero redraws; changed pose, one redraw.',
);
