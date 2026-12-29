// tests/browser/platform/demo-workspace.browser.mjs

import { build } from 'esbuild';

import { runBrowserPage } from '../../helpers/browser-page.mjs';

const fixture = await build({
    stdin: {
        resolveDir: process.cwd(),
        loader: 'tsx',
        contents: `
import {appConfig} from './src/app-config.js';
import {createRoot} from 'react-dom/client';
import {ProjectApplication} from './src/App.tsx';
import {config} from './src/config.js';
import {sampleScope} from './src/flows/sample.js';
import {prepareDemoWorkspace} from './src/components/auth/demo.js';
import {projectFileStore} from './src/projects/project-file-store.js';
import {snapshotProjectFiles} from './src/projects/project-files.js';
import {projectFileArchiveEntries} from './src/projects/project-file-archive.js';
import {jsonEntry,packFiles,projectArchiveRoot} from './src/projects/archive.js';
import {queuedTemplatePage} from './src/projects/template-start.js';
const check=(ok,text)=>{if (!ok)throw Error(text)};
const options=appConfig.auth.modes.demo={enabled:true};
const open=()=>prepareDemoWorkspace(new AbortController().signal);
async function exercise(){
    localStorage.setItem('lyrelabs-existing-profile','keep');
    await open();
    check(!sampleScope().userId&&!sampleScope().projectId,'default demo changed');
    const id=crypto.randomUUID();
    const file=await snapshotProjectFiles({directories:[],files:new Map([['main.txt',new Blob(['demo file'])]])});
    const metadata={id,docUrl:'yjs:'+id,name:'Seed project',description:'Fixture',type:'media',ownerId:'bundled-example',tags:[],createdAt:0,updatedAt:0};
    const zip=await packFiles([
        jsonEntry('manifest.json',{version:'1.0.0'}),
        jsonEntry('projects.json',[metadata]),
        ...await projectFileArchiveEntries([{head:{id:'starter',revision:file.revision},snapshots:[file]}],projectArchiveRoot(id)+'file-projects/'),
    ]);
    const realFetch=fetch;
    const catalogue={schemaVersion:1,templates:[{id:'fixture',name:'Demo',description:'Fixture',version:'1',category:'Test',tags:['ide'],downloadUrl:'fixture.zip',startPage:'ide'}]};
    let hits=0;
    window.fetch=async(url,options)=>{
        if(String(url).endsWith(config.projectTemplateCatalogue)) return Response.json(catalogue);
        if(String(url).endsWith('fixture.zip')) {hits++;return new Response(zip)}
        return realFetch(url,options);
    };
    history.replaceState({},'','#local');
    const initial=createRoot(document.body.appendChild(document.createElement('div')));
    initial.render(<ProjectApplication/>);
    for(let i=0;i<100;i++){
        if(document.querySelector('main.workspace-pages'))break;
        await new Promise(resolve=>setTimeout(resolve,100));
    }
    check(!!document.querySelector('main.workspace-pages:not([inert])'),'ordinary demo is read only');
    initial.unmount();
    options.seedTemplateId='fixture';
    await open();
    const first=sampleScope();
    check(first.userId.startsWith('demo-')&&first.projectId!==id,'isolated demo scope');
    check((await projectFileStore(first).read('starter')).revision===file.revision,'demo file missing');
    check(queuedTemplatePage(first.projectId)==='ide','seed page not queued');
    await open();
    check(hits===1&&sampleScope().projectId===first.projectId,'seed repeated');
    options.resetOnReload=true;
    await open();
    const reset=sampleScope();
    await open();
    check(hits===3&&sampleScope().projectId!==reset.projectId,'demo did not reset');
    check((await projectFileStore(sampleScope()).read('starter')).revision===file.revision,'fresh copy missing');
    check(!(await projectFileStore(reset).read('starter')),'old copy retained');
    check(!localStorage.getItem('lyrelabs-current-user'),'demo signed into an account');
    check(localStorage.getItem('lyrelabs-existing-profile')==='keep','guest cleanup crossed account boundary');
    options.readOnly=true;
    history.replaceState({},'','#local');
    const root=createRoot(document.body.appendChild(document.createElement('div')));
    root.render(<ProjectApplication/>);
    for(let i=0;i<100;i++){
        if(document.querySelector('main.workspace-pages[inert]'))break;
        await new Promise(resolve=>setTimeout(resolve,100));
    }
    check(!!document.querySelector('main.workspace-pages[inert]'),'workspace not read-only '+document.body.innerText);
    check(!!document.querySelector('#workspaceNav'), 'no sidebar');
    root.unmount();
}
exercise().then(()=>fetch('/result',{method:'POST',body:'OK'})).catch(e=>fetch('/result',{method:'POST',body:String(e)+' '+e.stack}));
`,
    },
    jsx: 'automatic',
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
    define: { 'process.env.NODE_ENV': '"production"' },
});

await runBrowserPage('<!doctype html><script type="module" src="/test.js"></script>', {
    modules: new Map([['/test.js', fixture.outputFiles[0].text]]),
});
