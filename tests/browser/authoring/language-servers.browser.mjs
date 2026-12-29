// tests/browser/authoring/language-servers.browser.mjs

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

import { sharedCorePlugin } from '../../../scripts/build/shared-core.mjs';
import { runBrowserPage } from '../../helpers/browser-page.mjs';
import { languageServerBridge } from '../../helpers/language-server-bridge.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const workspace = await mkdtemp(join(tmpdir(), 'lyrelabs-lsp-'));
const cases = [
    {
        server: 'typescript-language-server',
        language: 'typescript',
        path: 'lib/sample.ts',
        source: 'export const measure = 2;\nexport const total = measure + 1;',
        symbol: 'measure',
        rename: true,
    },
    {
        server: 'vscode-json-language-server',
        language: 'json',
        path: 'sample.json',
        source: '{"measure":2,"total":3}',
        symbol: 'measure',
    },
    {
        server: 'vscode-css-language-server',
        language: 'css',
        path: 'sample.css',
        source: '.measure { color: red; }',
        symbol: '.measure',
    },
];
const library = cases[0];
const consumer = "import { measure } from './lib/sample';";
await mkdir(join(workspace, 'lib'));
await writeFile(join(workspace, library.path), library.source);
await writeFile(join(workspace, 'consumer.ts'), consumer);
const config = JSON.stringify({ include: ['lib', 'consumer.ts'] });
await writeFile(join(workspace, 'tsconfig.json'), config);
const socket = await languageServerBridge(workspace, cases);
try {
    const source = `
 import {EditorView} from '@codemirror/view';
 import {embeddedRename} from './tests/browser/authoring/embedded-session.mjs';
 import {connectEditor} from './src/compat/language-session.js';
 import {languageConfig} from './src/language-services/config.js';
 const finish=body=>fetch('/result',{method:'POST',body});
 try{
 for(const item of ${JSON.stringify(cases)}){
 const extension=item.path.split('.').pop();
 const service=languageConfig({name:item.server,id:item.language,fileExtensions:[extension],languageIdMap:{[extension]:item.language},transportConfig:{type:'websocket',contentLength:true,url:'ws://127.0.0.1:${socket.address().port}/'+item.language},clientConfig:{rootUri:${JSON.stringify(pathToFileURL(workspace).href)}}});
 const editor=new EditorView({doc:item.source,parent:document.body});
 const job=new AbortController();
 try{
 const session=await connectEditor(editor,item.path,service,{completion:true,definition:true,diagnostics:true,format:true},job.signal,()=>!job.signal.aborted,()=>job.abort());
 const symbols=await session.navigation.targets('documentSymbol',[item.path]);
 if(!symbols.some(s=>s.name===item.symbol))throw Error(item.server+' symbols: '+JSON.stringify(symbols));
 editor.dispatch({selection:{anchor:item.source.lastIndexOf(item.symbol)+1}});
 if(item.rename){
 const files=[{path:item.path,original:item.source,mime:'text/plain'},{path:'consumer.ts',original:${JSON.stringify(consumer)},mime:'text/plain'}];
 const refs=await session.navigation.targets('references',files.map(f=>f.path));
 if(refs.length<2)throw Error('Missing references');
 for(const [from,to] of [['lib','newlib'],['lib/sample.ts','newlib/sample.ts']]){
 const [{changes:ops}]=await session.preview(undefined,files,{directories:['lib','newlib'],paths:[...files.map(f=>f.path),'newlib/sample.ts','tsconfig.json'],read:async path=>({path,original:${JSON.stringify(config)},mime:'application/json'})},{from,to});
 if(from==='lib'&&!ops.some(c=>c.path==='tsconfig.json'&&JSON.parse(c.value).include.includes('newlib')))throw Error('Missing configuration edit');
 if(!ops.some(c=>c.path==='consumer.ts'&&c.value.includes('./newlib/sample'))||!ops.some(c=>c.overwrite)||ops.at(-1)?.destination!==to)throw Error('Move: '+JSON.stringify(ops));
 }
 const targets=await session.navigation.targets('definition',[item.path]);
 if(!targets.some(t=>t.position.line===0))throw Error('Missing definition');
 const [{changes}]=await session.preview('reading',files);
 if(changes.find(c=>c.path===item.path)?.value!==item.source.replaceAll(item.symbol,'reading'))throw Error('Incomplete rename');
 }
 editor.dispatch({changes:{from:item.source.indexOf(item.symbol),to:item.source.indexOf(item.symbol)+item.symbol.length,insert:item.symbol+'Next'}});
 session.save();
 const changed=await session.navigation.targets('documentSymbol',[item.path]);
 if(!changed.some(s=>s.name===item.symbol+'Next'))throw Error(item.server+' did not synchronize edits');
 }finally{job.abort();editor.destroy()}
 if(item.rename)await embeddedRename(service,item,${JSON.stringify(consumer)});
 }
 await finish('OK');
 }catch(error){await finish(String(error.stack??error))}
 `;
    const { outputFiles } = await build({
        absWorkingDir: root,
        stdin: { contents: source, resolveDir: root },
        bundle: true,
        write: false,
        format: 'esm',
        platform: 'browser',
        target: 'es2022',
        plugins: [sharedCorePlugin(root)],
    });
    await runBrowserPage(
        '<!doctype html><body><script type="module" src="/src/servers.js"></script>',
        { modules: new Map([['/src/servers.js', outputFiles[0].text]]), timeout: 60000 },
    );
    console.log(
        'Language servers and embedded rename passed:',
        cases.map((c) => c.server).join(', '),
    );
} finally {
    for (const peer of socket.clients) peer.terminate();
    socket.close();
    await rm(workspace, { recursive: true, force: true });
}
