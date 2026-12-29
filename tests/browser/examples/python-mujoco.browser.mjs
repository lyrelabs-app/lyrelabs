// tests/browser/examples/python-mujoco.browser.mjs
import { access, readFile } from 'node:fs/promises';

import { runBrowserPage } from '../../helpers/browser-page.mjs';

const root = '/vendor/simulation/',
    py = `${root}python-pyodide/`,
    mj = `${root}mujoco/`;
const example = '/examples/projects/python-mujoco-arm-control/python-mujoco-arm-control.zip';
const assets = [example];
for (const base of [py, mj]) {
    try {
        const spec = JSON.parse(
            await readFile(
                new URL(`../../../app${base}runtime-assets.json`, import.meta.url),
                'utf8',
            ),
        );
        assets.push(`${base}runtime-assets.json`, ...Object.keys(spec.files).map((p) => base + p));
    } catch {
        throw Error(`Missing ${base} verified runtime; run npm run compile first`);
    }
}
assets.push(`${mj}python-bridge.json`);
for (const asset of assets) await access(new URL(`../../../app${asset}`, import.meta.url));
await runBrowserPage(
    `<!doctype html><body><script type="module">
import {createToolchainRegistry} from '/src/execution/tasks/catalogue.js';
import {executeTask} from '/src/execution/tasks/execute.js';
import {openVerifiedConsole} from '/src/execution/tasks/workspace-console.js';
import {readArchive} from '/src/projects/archive.js';
import {readProjectFileArchive} from '/src/projects/project-file-archive.js';
import {DataRegistry} from '/src/data/registry.js';
import {isSnapshot} from '/src/domains/simulation/contracts.js';
try{
 const archive=await readArchive(await(await fetch('${example}')).blob());
 const [project]=JSON.parse(await archive.get('projects.json').text());
 const [history]=await readProjectFileArchive(archive,'projects/'+project.id+'/lyrelabs/file-projects/');
 const saved=history.snapshots.find(s=>s.revision===history.head.revision);
 const registry=createToolchainRegistry(),data=new DataRegistry(),signal=new AbortController().signal;
 data.register({id:'simulation.snapshot',name:'Snapshot',persistence:'json',validate:isSnapshot});
 data.register({id:'json.object',name:'Object',persistence:'json',validate:v=>!!v&&typeof v==='object'&&!Array.isArray(v)});
 const run=(task,inputs={},hooks)=>executeTask({source:{project:history.head.id,revision:saved.revision,task},target:{kind:'browser'},inputs,settings:{}},saved,registry,data,signal,async()=>true,undefined,hooks);
 const once=await run('arm-once');const frame=once.outputs.snapshot.value;
 if(!isSnapshot(frame)||Math.abs(frame.engineTimeMs-2000)>1||!frame.scene3d.length)throw Error('Finite MuJoCo script failed');
 const args={inputs:{channels:{type:'json.object',value:{right:1}}},settings:{}};
 await run('arm-live',args.inputs,{async driveRetained(backend,signal){let r;for(let i=0;i<10;i++){r=await backend.call(args,signal);if(!isSnapshot(r.snapshot.value)||r.snapshot.value.step!==5*(i+1)||r.snapshot.value.state.targets[0]<=.65)throw Error('Retained MuJoCo stepping failed');}backend.dispose();return r;}});
 const events=[],controller=new AbortController(),repl=await openVerifiedConsole(registry,{id:'python',version:1},{kind:'browser'},saved,controller.signal,async()=>true,e=>events.push(e));
 try{await repl.write('import mujoco');await repl.write('print(mujoco.__version__)');if(!events.some(e=>e.kind==='log'&&e.message.includes('3.12.0')))throw Error('IDE console import failed');}finally{repl.close();await repl.closed;}
 await fetch('/result',{method:'POST',body:'OK'});
}catch(e){await fetch('/result',{method:'POST',body:String(e.stack||e)});}
</script>`,
    { assets, timeout: 120000 },
);
