// tests/browser/flows/flow-callables.browser.mjs
import { runBrowserPage } from '../../helpers/browser-page.mjs';

await runBrowserPage(
    `<!doctype html><body><script type="module">
import { createNodeRegistry } from '/src/flows/catalogue.js';
import { executeFlow } from '/src/flows/execution.js';
import { addNode, newFlow, connect, updateFlowCall, validateGraph } from '/src/flows/graph.js';
import { normalizeCallContract, PROJECT_BLOCK_MANIFEST } from '/src/flows/callables.js';
import { createCallableInterface, publishCallableSnapshot } from '/src/flows/call-authoring.js';
import { exportCallableCollection, importCallableCollection } from '/src/flows/call-archive.js';
import { createToolchainRegistry } from '/src/execution/tasks/catalogue.js';
import { TaskRunManager } from '/src/execution/tasks/manager.js';
import { listTaskRuns, taskRunJournal, acquireTaskRun } from '/src/execution/tasks/journal.js';
import { TASK_MANIFEST } from '/src/execution/tasks/descriptor.js';
import { snapshotProjectFiles } from '/src/projects/project-files.js';
import { projectFileStore } from '/src/projects/project-file-store.js';
import { setProjectScope } from '/src/projects/scope.js';
import { sampleScope, sameScope } from '/src/flows/sample.js';
const check=(ok,msg)=>{if(!ok)throw Error(msg)};
const rejects=async(p,pattern)=>{try{await p}catch(e){check(pattern.test(String(e)),String(e));return}throw Error('Expected rejection '+pattern)};
try {
 const scope={userId:'alice',projectId:'00000000-0000-4000-8000-000000000001'};
 localStorage.setItem('lyrelabs-current-user',scope.userId);setProjectScope(scope.projectId);
 const store=projectFileStore(scope),registry=createNodeRegistry();
 const descriptor={id:'calculate',toolchain:{id:'javascript',version:1},operation:'run',entrypoint:'main.js',targets:['browser'],outputs:[{id:'mean',type:'number'}],settings:[{id:'factor',type:'number',default:2}]};
 const contract=normalizeCallContract(descriptor),block={id:'calculate-block',version:1,name:'Calculate block'};
 const source=code=>snapshotProjectFiles({directories:[],files:new Map([[TASK_MANIFEST,new Blob([JSON.stringify({schemaVersion:1,tasks:[descriptor]})])],[PROJECT_BLOCK_MANIFEST,new Blob([JSON.stringify({schemaVersion:1,nodes:[{...block,task:'calculate',contract}]})])],['main.js',new Blob([code])]])});
 const original=await source('export function run(ctx){return {mean:{type:"number",value:3*ctx.settings.factor}}}');
 await store.commit('code',original,null);
 const later=await source('export function run(){return {mean:{type:"number",value:999}}}');await store.commit('code',later,original.revision);
 const manager=new TaskRunManager({current:s=>sameScope(s,sampleScope()),read:(s,p,r)=>projectFileStore(s).read(p,r),journal:taskRunJournal,lock:acquireTaskRun,registry:createToolchainRegistry(),data:registry.data});
 let allowed=true,authorizations=0;
 const host={readFileProject:(p,r)=>store.read(p,r),invokeTask:async(request,signal)=>{const handle=manager.start(scope,request,async()=>{authorizations++;return allowed});const cancel=()=>manager.cancel(scope,handle.id);signal.addEventListener('abort',cancel,{once:true});if(signal.aborted)cancel();try{return await handle.completion}finally{signal.removeEventListener('abort',cancel)}}};
 let inner=addNode(newFlow('Threshold'),registry,'math.threshold',1,0,0);const api=createCallableInterface(inner,registry);api.contract.settings.push({id:'threshold',type:'number',default:5});api.settings.threshold={node:inner.nodes[0].id,setting:'threshold'};
 const first=await publishCallableSnapshot(inner,api,registry);await store.commit('threshold',first,null);
 const sub={schemaVersion:1,kind:'subflow',project:'threshold',revision:first.revision,entry:inner.id,contract:api.contract};
 let middle=addNode(newFlow('Nested'),registry,'flow.subflow',1,0,0);middle=updateFlowCall(middle,registry,middle.nodes[0].id,sub);
 const midApi=createCallableInterface(middle,registry);const mid=await publishCallableSnapshot(middle,midApi,registry);await store.commit('nested',mid,null);
 let root=addNode(newFlow('Outer'),registry,'flow.task',1,0,0);root=updateFlowCall(root,registry,root.nodes[0].id,{schemaVersion:1,kind:'task',project:'code',revision:original.revision,entry:'calculate',contract,block,target:{kind:'browser'}});
 root=addNode(root,registry,'flow.subflow',1,200,0);root=updateFlowCall(root,registry,root.nodes[1].id,{schemaVersion:1,kind:'subflow',project:'nested',revision:mid.revision,entry:middle.id,contract:midApi.contract});
 root=connect(root,registry,{from:root.nodes[0].id,out:'mean',to:root.nodes[1].id,in:'number'});
 check(authorizations===0,'authoring ran code');
 const run=await executeFlow(root,registry,undefined,{inputs:{},models:host});check(run.outputs.get(root.nodes[0].id).mean.value===6,'executed current head instead of pinned revision');check(run.outputs.get(root.nodes[1].id).decision.value===2,'nested result');
 const rows=await listTaskRuns(scope);check(rows.length===1 && rows[0].parent.rootRun===run.id && rows[0].source.revision===original.revision,'journal provenance');
 const collection={schemaVersion:1,id:'cp03-demo',version:1,name:'Demo',description:'CP03',flows:[root]};
 const archive=await exportCallableCollection(collection,registry,(p,r)=>store.read(p,r));const imported=await importCallableCollection(archive,registry);check(imported.histories.length===3,'missing transitive dependencies');check(imported.histories.find(h=>h.head.id==='code').snapshots.length===1,'included unrelated head');await store.retainHistory(imported.histories.find(h=>h.head.id==='code'));check((await store.list()).find(h=>h.id==='code').revision===later.revision,'import moved current head');
 const invalid=structuredClone(root);invalid.nodes[0].call.contract.outputs[0].id='different';check(validateGraph(invalid,registry).errors.length>0,'invalid edge ignored');
 allowed=false;await rejects(executeFlow(root,registry,undefined,{inputs:{},models:host}),/not authorized/);allowed=true;
 const missing={...host,readFileProject:async()=>undefined};await rejects(executeFlow(root,registry,undefined,{inputs:{},models:missing}),/missing/);
 const bad=structuredClone(root);bad.nodes[0].call.block.name='changed';await rejects(executeFlow(bad,registry,undefined,{inputs:{},models:host}),/manifest mismatch/);
 localStorage.setItem('lyrelabs-current-user','bob');await rejects(executeFlow(root,registry,undefined,{inputs:{},models:host}),/changed/);
 await fetch('/result',{method:'POST',body:'OK'});
}catch(e){await fetch('/result',{method:'POST',body:String(e)+'\\n'+e.stack})}
</script>`,
    { assets: ['/vendor/task-javascript-parser.mjs'], timeout: 30000 },
);
console.log(
    'CP03 browser: real managed JavaScript, nested subflows, pinning, provenance, archive, authorization and scope passed',
);
