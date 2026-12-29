// tests/browser/flows/german-ui.browser.mjs
// German rendering and shared Flow menu integration.
import { randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

import { sharedCorePlugin } from '../../../scripts/build/shared-core.mjs';
import { runBrowserPage } from '../../helpers/browser-page.mjs';
import { projectScopeFixture } from '../../helpers/project-scope.mjs';
import { loadStylesheet } from '../../helpers/stylesheet.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const name = `german-flow-${randomUUID()}.js`;
const path = resolve(root, 'app/src', name);
const german = await readFile(resolve(root, 'translations/de.json'), 'utf8');
try {
    await build({
        absWorkingDir: root,
        bundle: true,
        format: 'esm',
        platform: 'browser',
        target: 'es2022',
        jsx: 'automatic',
        outfile: path,
        define: { 'process.env.NODE_ENV': '"production"' },
        plugins: [sharedCorePlugin(root)],
        stdin: {
            resolveDir: root,
            loader: 'tsx',
            contents: `
import {createRoot} from 'react-dom/client';
import {ProjectContext} from './src/contexts/ProjectContext.js';
import {FlowPage} from './src/components/flows/FlowPage.js';
import {CircuitLibrary} from './src/components/circuits/CircuitLibrary.js';
import {circuitLibrary} from './src/domains/numerical-model/circuit-library.js';
import {SectionSummary} from './src/components/common/SectionSummary.js';
import {createNodeRegistry} from './src/flows/catalogue.js';
import {addNode,newFlow} from './src/flows/graph.js';
import {installTranslations,t,localizeDiagnostic} from './src/i18n.js';
import {sampleScope} from './src/flows/sample.js';
import {setProjectScope} from './src/projects/scope.js';
${projectScopeFixture}
import {saveAuthoredFlow} from './src/workspace/state/resource-authoring.js';
const check=(ok,message)=>{if(!ok)throw Error(message)};
const delay=(ms)=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(fn,message){for(let i=0;i<200;i++){const value=fn();if(value)return value;await delay(25);}throw Error(message);}
const summary=(key,...args)=>[...document.querySelectorAll('summary')].find(el=>el.getAttribute('aria-label')===t(key,...args)&&el.getClientRects().length);
const button=(text)=>[...document.querySelectorAll('button')].find(el=>!el.disabled&&el.getClientRects().length&&(el.textContent.trim()===text||el.getAttribute('aria-label')===text));
try {
    installTranslations('de', ${german});
    document.documentElement.lang='de';
    localStorage.setItem('lyrelabs-current-user','german-ui');
    const project='11111111-1111-4111-8111-111111111111';
    setProjectScope(project);
    setTestScope('engineering');
    const registry=createNodeRegistry();
    const initial=addNode(newFlow('User-authored Flow'),registry,'ui.button',1,60,60);
    saveAuthoredFlow(initial,sampleScope());
    const root=createRoot(document.getElementById('root'));
    root.render(<ProjectContext.Provider value={{user:{id:'german-ui'},project:{id:project}}}><FlowPage active /><details open><SectionSummary>Prüfung</SectionSummary></details></ProjectContext.Provider>);
    const block=await until(()=>document.querySelector('[data-flow-block-id]'),'Flow block missing');
    check(block.textContent.includes(t('Workspace button')),'Block name untranslated: '+block.textContent);
    check(block.textContent.includes(t('Pressed')),'Port label untranslated');
    const section=document.querySelector('.section-summary');
    const glyph=section.querySelector('svg');
    check(glyph.getBoundingClientRect().width>=parseFloat(getComputedStyle(section).fontSize),'Disclosure smaller than label font');
    const edit=await until(()=>summary('Flow actions'),'Flow action menu missing');
    edit.click();
    const nested=await until(()=>summary('{{0}} options',t('Edit flow')),'Edit action submenu missing');
    nested.click();
    (await until(()=>button(t('Execution configuration')),'Execution configuration missing')).click();
    await until(()=>document.querySelector('dialog[open] select'),'Execution configuration did not open');
    (await until(()=>button(t('Done')),'Done button missing')).click();
    const overflow=await until(()=>document.querySelector('#flow-header-overflow > summary')||[...document.querySelectorAll('summary')].find(el=>el.getAttribute('aria-label')===t('More actions')&&el.getClientRects().length),'Collection menu missing');
    if(!summary('{{0}} options',t('Import')))overflow.click();
    (await until(()=>summary('{{0}} options',t('Import')),'Import submenu missing')).click();
    const source=await until(()=>document.querySelector('input[aria-label="'+t('Import Flow source')+'"]'),'Source input missing');
    source.click=()=>{};
    for(const [format,extension] of [['Simulink','.slx'],['Xcos','.xcos'],['Modelica','.mo'],['FMI 2.0 FMU','.fmu'],['Octave / MATLAB','.omodel'],['SPICE','.cir'],['LTspice','.asc'],['KiCad','.kicad_sch'],['CircuitJS','.circuitjs'],['Circuit ZIP','.zip']]){
        const item=await until(()=>button(t('Import {{0}}',t(format))),'Missing import '+format);
        item.click();
        check(source.accept.includes(extension),'Wrong file filter for '+format+': '+source.accept);
        if(!summary('{{0}} options',t('Import'))&&!overflow.parentElement.open) overflow.click();
        (await until(()=>summary('{{0}} options',t('Import')),'Import submenu did not reopen')).click();
    }
    check(localizeDiagnostic(new Error('No installed Flow importer for this file'))!== 'No installed Flow importer for this file','Untranslated error');
    root.render(<div className="dock-layout" style={{height:'100dvh'}}><CircuitLibrary scope={sampleScope()} library={circuitLibrary(registry,()=>true,t)}
        labels={new Map()} nodes={[]} selected="" select={()=>{}} insert={()=>{}} disabled={false} /></div>);
    const label=await until(()=>document.querySelector('[data-add-part="physical.voltage"] .explorer-name'),'Missing circuit part');
    check(label.textContent===t('DC voltage source'),'Untranslated circuit part');
    const word=document.createRange();
    word.selectNodeContents(label);
    check(word.getClientRects().length===1 && label.scrollWidth<=label.clientWidth,'Split or clipped component name: '+label.textContent);
    const splitter=document.querySelector('.dock-width-resizer');
    splitter.dispatchEvent(new KeyboardEvent('keydown',{key:'Home',bubbles:true}));
    await until(()=>splitter.ariaValueNow===splitter.ariaValueMin,'Circuit library did not shrink');
    const row=label.closest('button');
    check(row.scrollWidth<=row.clientWidth && label.scrollWidth<=label.clientWidth,'Component name overflow at minimum width');
    await fetch('/result',{method:'POST',body:'OK'});
} catch(error){await fetch('/result',{method:'POST',body:String(error.stack??error)});}
`,
        },
    });
    const css = await loadStylesheet('app/styles/global.css');
    await runBrowserPage(
        '<!doctype html><meta charset="utf-8"><style>' +
            css +
            '</style><div id="root"></div><script type="module" src="/src/' +
            name +
            '"></script>',
        { timeout: 60000 },
    );
    console.log(
        'German Flow nodes, ports, diagnostics, chevrons, grouped actions and circuit labels passed',
    );
} finally {
    await rm(path, { force: true });
}
