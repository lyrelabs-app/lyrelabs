// tests/browser/authoring/design-exchange.browser.mjs
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

import { sharedCorePlugin } from '../../../scripts/build/shared-core.mjs';
import { runBrowserPage } from '../../helpers/browser-page.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const fixtures = await Promise.all(
    ['cir', 'asc', 'circuitjs', 'kicad_sch'].map(async (ext) => {
        const name = `charging.${ext}`;
        return [name, await readFile(`${root}tests/fixtures/numerical/${name}`, 'utf8')];
    }),
);
const source = `
import {schematicExchange} from './src/components/circuits/schematic-exchange.js';
import {profileExchange} from './packages/plugins/cad/src/profile-exchange.js';
import {newCircuit,schematicLayout} from './src/domains/numerical-model/schematic.js';
import {createNodeRegistry} from './src/flows/catalogue.js';
import {executeFlow} from './src/flows/execution.js';
import {createFlowImporterRegistry} from './src/flows/importer-catalogue.js';
import {prepareFlowImport} from './src/flows/importers.js';
import {cadDocument,cadRow,newDesign,readDesign} from './src/recipes/packages/lyrelabs.mesh-viewport/cad-document.js';
const registry = createNodeRegistry();
const check = (ok,message) => { if (!ok) throw Error(message); };
const report = body => fetch('/result',{method:'POST',body});
const codec = editor => import(new URL('/vendor/editors/everything/'+editor+'/exchange.js',location.href).href);
async function save(editor,file) {
    const frame = document.createElement('iframe');
    frame.width = 1024;
    frame.height = 768;
    frame.src = '/vendor/editors/everything/'+editor+'/index.html';
    try {
        await new Promise(resolve=>{
            frame.onload=resolve;
            document.body.append(frame);
        });
        const session = await frame.contentWindow.lyreEditor.open(file);
        await session.flush();
        return new Blob([await session.serialize()]);
    } finally {
        frame.remove();
    }
}
async function voltage(flow) {
    const run = await executeFlow(flow,registry);
    const capacitor = flow.nodes.find(node=>node.type==='physical.capacitor');
    return run.outputs.get(capacitor.id).series.value.channels[0].values[100];
}
try {
    const circuits = await codec('circuits');
    const variants = circuits.components();
    for(const part of variants){
        const pins=Array.from({length:['npn','pnp','nmos','pmos'].includes(part.kind)?3:2},()=>({}));
        const project=await circuits.write({name:'Component',parts:[{id:'test',componentId:part.id,kind:part.kind,pins,x:120,y:120,value:'1'}]});
        check((await circuits.read(project)).parts[0].componentId===part.id,'Missing '+part.id);
    }
    const importers = createFlowImporterRegistry();
    for (const [name,text] of ${JSON.stringify(fixtures)}) {
        const {flow} = await prepareFlowImport(new File([text],name),importers,registry,{project:'test',flow:'circuit'});
        const initial = schematicLayout(flow);
        const file = await circuits.write(schematicExchange.describe(initial,registry));
        const data = JSON.parse(await file.text());
        const resistor = initial.nodes.find(n=>n.type==='physical.resistor');
        const part = data.documents.find(d=>d.kind==='sch').objects.find(o=>o.uid===resistor.id);
        const footprint = file => file.documents.find(d=>d.kind==='pcb').objects.find(o=>o.uid===resistor.id);
        const pad = footprint(data);
        check(pad && pad.designator===part.designator,name+' footprint identity');
        pad.x+=2;
        if (name.endsWith('.cir')) pad.value='4k7';
        else part.value='4k7';
        const edited = new File([JSON.stringify(data)],'board.circuits');
        const model = await circuits.read(await save('circuits',edited));
        const next = schematicExchange.update(initial,model,registry,false);
        check(Math.abs(await voltage(initial)-6.32)<0.025,name+' input voltage');
        check(Math.abs(await voltage(next)-1.916)<0.025,name+' edited voltage');
        check(JSON.stringify(next.edges)===JSON.stringify(initial.edges),name+' edge identity');
        check(next.source.format===initial.source.format,name+' provenance');
        const updated = await circuits.write(schematicExchange.describe(next,registry),edited);
        const axial = {...next, nodes:next.nodes.map(n=>n.id===resistor.id?{...n,componentId:'res-axial'}:n)};
        const changed=await circuits.write(schematicExchange.describe(axial,registry),updated);
        const physical=footprint(JSON.parse(await changed.text()));
        check(physical.comp==='res-axial' && physical.x===pad.x,name+' footprint replacement');
        const restored=schematicExchange.update(next,await circuits.read(changed),registry);
        check(restored.nodes.find(n=>n.id===resistor.id).componentId==='res-axial',name+' component selection');
        check(JSON.stringify(next.edges)===JSON.stringify(restored.edges),name+' connections after package change');
        const placed = footprint(JSON.parse(await updated.text()));
        check(placed.x===pad.x && placed.uid===resistor.id,name+' retained board placement');
        const boardChange=JSON.parse(await changed.text());
        footprint(boardChange).comp=part.comp;
        const reselected=await circuits.read(new Blob([JSON.stringify(boardChange)]));
        check(reselected.parts.find(p=>p.id===resistor.id).componentId===part.comp,name+' board package back to Flow');
        footprint(boardChange).comp=data.documents.find(d=>d.kind==='sch').objects.find(p=>p.uid===initial.nodes.find(n=>n.type==='physical.capacitor').id).comp;
        let incompatible=false;
        try{await circuits.read(new Blob([JSON.stringify(boardChange)]))}catch{incompatible=true}
        check(incompatible,name+' incompatible package accepted');
        if (name.endsWith('.cir')) {
            part.value='10k';
            let rejected=false;
            try { await circuits.read(new Blob([JSON.stringify(data)])); } catch { rejected=true; }
            check(rejected,'Conflicting resistor values must stop the exchange');
        }
        const imported = schematicExchange.update(newCircuit(registry,'Copy'),model,registry,true);
        check(imported.nodes.find(n=>n.id===resistor.id)?.settings.resistance===4700,name+' standalone import');
    }
    const parts = [0,1].map(i=>({id:'r'+i,kind:'resistor',value:'1k',x:i*200,y:0,pins:[{net:'n'+i},{net:'n'+(i+1)}]}));
    const board = '(kicad_pcb (version 20240108) (generator pcbnew) '+
        '(net 1 "IN")(net 2 "MID")(net 3 "OUT")(gr_rect (start 0 0) (end 40 20) (layer "Edge.Cuts"))'+
        [0,1].map(i=>'(footprint "R_0805" (layer "F.Cu") (at '+(10+i*10)+' 10) '+
            '(property "Reference" "R'+(i+1)+'" (at 0 -2)) (property "Value" "1k" (at 0 2)) '+
            [1,2].map(n=>'(pad "'+n+'" smd rect (at '+(n*2-3)+' 0) (size 1 1) (layers "F.Cu") '+
                '(net '+(i+n)+' "'+['','IN','MID','OUT'][i+n]+'"))').join(' ')+')').join(' ')+')';
    const attach = text => circuits.importFile(new File([text],'series.kicad_pcb'),{name:'Series',parts});
    const matched = await attach(board);
    const project = JSON.parse(await (await circuits.write({name:'Series',parts},matched)).text());
    const pads = project.documents.find(d=>d.kind==='pcb').objects.filter(o=>o.t==='comp');
    check(pads.length===2 && pads[0].uid==='r0' && pads[1].x===20000000,'Lost board position or reference');
    check(pads[0].padNets[2]===pads[1].padNets[1],'Lost board connectivity');
    const layout = JSON.parse(await matched.text());
    layout.documents=layout.documents.filter(d=>d.kind==='pcb');
    layout.documents[0].objects.find(o=>o.t==='comp').value='3k3';
    const native=await circuits.importFile(new File([JSON.stringify(layout)],'board.circuits'),{name:'Series',parts});
    const linked=await circuits.read(native);
    check(linked.parts[0].id==='r0' && linked.parts[0].value==='3k3','Native PCB value did not reach schematic');
    let mismatch=false;
    try { await attach(board.replace('(net 2 "MID"))','(net 3 "OUT"))')); }
    catch (error) { mismatch=/Check the net/.test(error.message); }
    check(mismatch,'Board shorts must stop import');
    const series = await circuits.read(await circuits.write({name:'Series',parts}));
    const wired = schematicExchange.update(newCircuit(registry,'Series'),series,registry,true);
    check(wired.nodes.length===3 && wired.edges.length===2,'Expected one shared junction');
    check(JSON.stringify(schematicExchange.update(wired,series,registry,false))===JSON.stringify(wired),'Unstable junction');
    const cad = await codec('cad');
    const design = newDesign('Bearing support');
    design.rows = [cadRow('box'),cadRow('cylinder',{operation:'cut',radius:2}),cadRow('fillet')];
    const model = cadDocument(design,registry);
    const original = await cad.write(profileExchange.describe(model,registry));
    const drawing = await cad.read(await save('cad',new File([original],'drawing.cad')));
    drawing.profiles[1].radius=3;
    const {rows} = readDesign(profileExchange.update(model,drawing,registry,false));
    check(rows[1].settings.radius===3 && rows[1].settings.operation==='cut','Lost bore operation');
    check(rows[2].kind==='fillet' && rows[2].id===design.rows[2].id,'Lost solid feature');
    const life = new AbortController();
    const runtime = await import(new URL('/src/recipes/packages/lyrelabs.mesh-viewport/cad-runtime.js',location.href).href);
    const body = await runtime.buildModel([{kind:'torus', radius:12, radius2:2}], 'step',0.1,life.signal);
    const part = cadRow('import',{format:'step',rx:20,z:8,rz:15});
    part.file={path:'ring.step',reference:JSON.stringify({id:'ring',revision:'a'.repeat(64)})};
    const solid = cadDocument({...newDesign('Retaining ring'),rows:[part]},registry);
    const projected=await profileExchange.prepare(profileExchange.describe(solid),solid,async()=>body.blob,life.signal);
    check(projected.profiles[0].lines.length>16,'Missing projected edges');
    const sheet=await cad.write(projected);
    const plan=await cad.read(await save('cad',new File([sheet],'ring.cad')));
    check(!profileExchange.needsRefresh(plan,projected),'Stale projection');
    plan.profiles[0].x=30;
    plan.profiles[0].angle=45;
    const moved=profileExchange.update(solid,plan,registry,false);
    const [ring]=readDesign(moved).rows;
    check(ring.settings.rz===45 && ring.settings.rx===20 && ring.settings.z===8 && ring.settings.x===30,'Lost placement');
    check(ring.file.reference===part.file.reference && JSON.stringify(moved.edges)===JSON.stringify(solid.edges),'Detached solid');
    const {suppressed,...settings}=ring.settings;
    const rebuilt=await runtime.buildModel([{...settings,kind:'import',blob:body.blob}], 'step',0.1,life.signal);
    check(Math.abs(rebuilt.volume-body.volume)<0.001 && rebuilt.bounds[0][0]>10,'Solid did not rebuild at its new position');
    life.abort();
    await report('OK');
} catch(error) { await report(error.stack ?? String(error)); }
`;
const { outputFiles } = await build({
    absWorkingDir: root,
    stdin: { contents: source, resolveDir: root },
    write: false,
    bundle: true,
    format: 'esm',
    target: 'es2022',
    plugins: [sharedCorePlugin(root)],
});
await runBrowserPage(
    '<!doctype html><script type="module" src="/src/design-exchange.js"></script>',
    {
        timeout: 90000,
        webgl: true,
        modules: new Map([
            ['/src/design-exchange.js', outputFiles[0].text],
            [
                '/src/cad-worker.js',
                "import './recipes/packages/lyrelabs.mesh-viewport/cad-worker.js';",
            ],
        ]),
        assets: ['cad', 'circuits']
            .map((editor) => `/vendor/editors/everything/${editor}/index.html`)
            .concat('/vendor/cad-kernel.mjs', '/vendor/replicad_single.wasm'),
    },
);
console.log('Native drawing, schematic and Flow exchange passed.');
