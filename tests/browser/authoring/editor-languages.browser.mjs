// tests/browser/authoring/editor-languages.browser.mjs
import { readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

import { sharedCorePlugin } from '../../../scripts/build/shared-core.mjs';
import { runBrowserPage } from '../../helpers/browser-page.mjs';
import { loadStylesheet } from '../../helpers/stylesheet.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const source = String.raw`
import { verifySyntaxThemes,verifyBackgroundGrammar,verifyPendingCompletion,verifyWorkerFallback,verifyLanguageSwitch } from "./tests/browser/authoring/editor-syntax.mjs";
import { verifyProjectNavigation } from "./tests/browser/authoring/project-navigation.mjs";
import { verifyEmbedded } from "./tests/browser/authoring/embedded-languages.mjs";
import {framePlayer} from './src/components/publication/renderers/frame-player.js';
import {createCodeEditor,replaceCode} from './src/components/common/code-editor/runtime.js';
import {OutputIndex} from './src/publication/source-map.js';
import {EditorState,Text} from '@codemirror/state';
import {ensureSyntaxTree,language as languageFacet} from '@codemirror/language';
import {CompletionContext,snippet} from '@codemirror/autocomplete';
import {formatterSettings,codeLanguages,loadCodeLanguage,languageTools,languageGrammars,languageForPath} from './src/components/common/code-editor/languages.js';
import {symbols,projectTargets,projectCompletion,languageOutline} from './src/components/common/code-editor/local-navigation.js';
const check=(ok,name)=>{if(!ok)throw Error(name)};
try{
 await verifyProjectNavigation(check);
 await verifyEmbedded(check);
 await verifySyntaxThemes(check);
 await verifyWorkerFallback(check);
 await verifyLanguageSwitch(check);
 {
    const host=document.body.appendChild(document.createElement('div'));
    const editor=createCodeEditor(host,{value:'',label:'Linked fields',onChange:()=>{}});
    const {view}=editor;
    const latex=await languageTools('latex');
    const env=snippet(latex.snippets.environment);
    const key=k=>view.contentDOM.dispatchEvent(new KeyboardEvent('keydown',{key:k,bubbles:true,cancelable:true}));
    for(const action of ['Enter','Escape','complete']){
        env(view,null,0,view.state.doc.length);
        check(view.state.selection.ranges.length===2,'Missing linked name');
        view.dispatch(view.state.replaceSelection('e'));
        if(action==='complete'){
            const pos=view.state.selection.main.head;
            const result=await latex.complete(new CompletionContext(view.state,pos,true,view));
            const choice=result.options.find(c=>c.label==='enumerate');
            choice.apply(view,choice,result.from,pos);
            check(view.state.sliceDoc().includes('\\end{enumerate}'),'Unmatched closing name');
        }else key(action);
        check(view.state.selection.ranges.length===1,'Linked cursors remained after '+action);
        view.dispatch(view.state.replaceSelection('Z'));
        check(view.state.doc.lines===3 && view.state.sliceDoc().split('Z').length===2,'Repeated input after '+action);
    }
    editor.dispose();
    host.remove();
 }
 {
    const host=document.body.appendChild(document.createElement('div'));
    const options={value:'    - Note',label:'Paragraph',onChange:()=>{},preferences:{autoIndent:false,direction:'rtl'}};
    const editor=createCodeEditor(host,options);
    const view=editor.view;
    view.dispatch({selection:{anchor:view.state.doc.length},effects:editor.compartments.language.reconfigure(await loadCodeLanguage('typst'))});
    check(getComputedStyle(view.contentDOM).direction==='rtl','RTL editor preference');
    view.contentDOM.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));
    check(view.state.sliceDoc()===options.value+'\n','Auto-indent off still added a list marker or spaces');
    editor.configure({...options,preferences:{direction:'ltr',autoIndent:true}});
    check(getComputedStyle(view.contentDOM).direction==='ltr','LTR editor preference');
    editor.dispose();
    host.remove();
 }
 for (const {id} of codeLanguages()){
    const options=languageGrammars(id);
    for(const alternate of options.length ? options.map(option=>option.value) : ['auto']){
       const doc='// Example\nconst x = "value";\n= Chapter\n#let count = 3\n/* a\nb */';
       const state=EditorState.create({doc,extensions:[await loadCodeLanguage(id,alternate)]});
       check(ensureSyntaxTree(state,doc.length,5000)?.length===doc.length,'Grammar: '+id+' '+alternate);
    }
 }
 check(['native','stex','textmate','shiki'].every(id=>languageGrammars('latex').some(item=>item.value===id)), 'Missing LaTeX grammar');
 for(const [path,id] of [['outline.org','org'],['diagram.gv','dot'],['paper.mkiv','context'],['section.adoc','asciidoc'],['script.pyi','python'],['study.qmd','markdown']])check(languageForPath(path)===id,'Grammar discovery '+path);
 const adoc=EditorState.create({doc:'= Heading',extensions:[await loadCodeLanguage('asciidoc')]});
 check(adoc.languageDataAt('commentTokens',0).some(v=>v.line==='//'),'TextMate-only comment tokens');
 check(adoc.languageDataAt('autocomplete',0).length,'TextMate snippets');
 const qmd=EditorState.create({doc:'## Heading',extensions:[await loadCodeLanguage('markdown','textmate',()=>({path:'paper.qmd'}))]});
 check(qmd.facet(languageFacet)?.name==='text.html.quarto','Quarto grammar follows the extension');
 const tools=await languageTools('latex');
 const latexSource='\\begin{itemize}\nHello \\LaTeX\n\\end{itemize}';
 const [two, four]=await Promise.all([2,4].map(tabSize=>tools.format(latexSource,{tabSize,signal:new AbortController().signal})));
 check(two.includes('\n    Hello \\LaTeX') && four.includes('\n        Hello \\LaTeX'),'Concurrent tex-fmt indentation');
 const local = async (id, input, settings={}) => (await languageTools(id)).format(input,{tabSize:2,settings,signal:new AbortController().signal});
 for(const id of ['typst','latex','python','markdown','typescript']) {
   const fields=formatterSettings(id);
   check(fields.find(f => f.id==='languages.'+id+'.format-on-save')?.defaultValue===false,'Opt-in format on save '+id);
   check(fields.some(f => f.id.endsWith('.formatter') && f.options.map(o=>o.value).join()==='auto,local,server'),'Formatter choices '+id);
 }
 const [typst,python,markdown] = await Promise.all([
    local('typst','#let x=1+2\n#import "test.typ": b, a',{sort:true}),
    local('python',"def greet( name ):\n return \"Hi, \"+name",{quotes:'single',indent:3}),
    local('markdown','# Title\n\n-  One   \n-  Two'),
 ]);
 check(typst.includes('#let x = 1 + 2') && typst.includes(': a, b'),'Typstyle imports and arithmetic '+typst);
 check((await local('typst','#import "test.typ": b, a',{sort:false})).includes(': b, a'),'Typstyle preserve imports');
 check(python.includes("def greet(name):\n   return 'Hi, ' + name"),'Ruff quotes and indent '+python);
 check(markdown.includes('- One\n- Two'),'Markdown formatter '+markdown);
 check(await local('python','def ()').then(()=>false,()=>true),'Invalid Python rejected');
 check((await local('latex',latexSource,{tabs:true})).includes('\tHello'),'tex-fmt tabs');
 const abort=new AbortController();
 abort.abort();
 const cancelled=await tools.format(latexSource,{tabSize:4,signal:abort.signal}).then(()=>false,err=>err.name==='AbortError');
 check(cancelled,'Cancelled tex-fmt worker');
 const cell='~~~{python}\n#| echo: false\nvalue=2+3\n~~~';
 const report=await local('markdown','---\ntitle: Findings\n---\n\n'+cell+'\n\nData [@alpha].');
 check(report.includes('title: Findings') && report.includes('#| echo: false\nvalue=2+3') && report.includes('[@alpha]'),'Preserve report source '+report);
 const host=document.createElement('div');
 document.body.append(host);
 let incoming='first';
 const linked=createCodeEditor(host,{value:incoming,readOnly:true,bindingText:()=>incoming,label:'Shared source',onChange(){}});
 linked.view.dispatch({changes:{from:0,insert:'local'}});
 check(linked.view.state.doc.toString()===incoming,'Reject local input during save');
 incoming='shared first';
 linked.view.dispatch({changes:{from:0,insert:'shared '}});
 check(linked.view.state.doc.toString()===incoming,'Retain shared updates during save');
 linked.dispose();host.remove();
 const animations=await tools.preview();
 const sequences=animations.sequences([{fieldName:'anm7',id:'owner'},{fieldName:'7.1',id:'last'},{fieldName:'7.0',id:'first'},{fieldName:'9.0',id:'unrelated'}]);
 check(sequences.length===1&&sequences[0].frames.join(',')==='first,last','Widget frame order and ownership');
 const layers=animations.sequences([{fieldName:'anm8',id:'surface',actions:new Map([['PageVisible',['a8_fps=12;']]])},{fieldName:'8.StepRight',id:'next'}],{p2:{name:'8.1'},unrelated:{name:'9.1'},p1:{name:'8.0'}});
 check(layers.length===1&&layers[0].kind==='layer'&&layers[0].fps===12&&layers[0].frames.join(',')==='p1,p2','Optional content order and frame rate');
 const painted=[];let playback;
 const player=framePlayer(layers[0],async n=>painted.push(n),p=>playback=p,e=>{throw e});
 player.command(layers[0].controls.get('next'));await Promise.resolve();
 player.command('first');await Promise.resolve();
 player.command('backward');check(playback.playing,'Reverse playback');playback.toggle();check(!playback.playing,'Pause reverse playback');
 player.command('faster');check(playback.fps>12,'Frame speed');player.command('reset');check(playback.fps===12,'Restore speed');
 player.dispose();check(painted.slice(0,2).join(',')==='1,0','Frame navigation');
 for(const language of ['latex','typst']){
    const provider=await languageTools(language);
    const count=await provider.statistics(language==='latex'?'Three simple words. % hidden':'Three simple words. // hidden',new AbortController().signal);
    check(count.words===3,language+' statistics '+JSON.stringify(count));
    const ref=language==='latex'?'\\ref{':'@';
    const path=language==='latex'?'paper.tex':'paper.typ';
    const include=language==='latex'?'\\input{chapters/body}':'#include "chapters/body.typ"';
    const child=path.replace('paper','chapters/body');
    const chapter=language==='latex'?'A nested chapter.':'#json("data.json").description';
    const project={main:path,files:new Map([[child,new Blob([chapter])],['chapters/data.json',new Blob(['{"description":"A nested chapter."}'])]])};
    const merged=await provider.statistics('One. '+include,new AbortController().signal,project);
    check(merged.words===4,language+' included words '+JSON.stringify(merged));
    const source=Array.from({length:30000},(_,i)=>i%100===0?(language==='latex'?'\\section{Results}\\label{result'+i+'}':'= Results <result'+i+'>'):'A measured response.').join('\n')+ref;
    const host=document.createElement('div');document.body.append(host);
    let emitted;
    const session={};
    const editor=createCodeEditor(host,{session,value:source,onChange:value=>emitted=value,label:language});
    const view=editor.view;
    view.dispatch({effects:editor.compartments.language.reconfigure(await loadCodeLanguage(language))});
    await verifyBackgroundGrammar(check,view,language);
    const outline=await languageOutline(language,path,session.document.doc);
    check(outline.length===300 && outline.at(-1).position.line===29900, language+' initial outline');
    const choices=await projectCompletion(new CompletionContext(view.state,view.state.doc.length,true),path,provider,{paths:()=>[path],current:()=>true});
    check(choices?.options.length===300,language+' reference completion');
    view.dispatch({changes:[{from:1,insert:'abc'},{from:7000,to:7002,insert:'\n'},{from:source.length,insert:'result'}]});
    check(emitted===view.state.sliceDoc(),language+' incremental edits');
    const moved=await languageOutline(language,path,session.document.doc);
    check(moved.at(-1).position.line===29901&&session.document.value===emitted,language+' outline line after insertion');
    await verifyPendingCompletion(check,view,language);
    await verifyBackgroundGrammar(check,view,language);
    replaceCode(view,'first\nsecond');view.dispatch({changes:{from:0,insert:'new '}});
    check(emitted==='new first\nsecond',language+' edits after replacement');
    editor.dispose();
    check(!session.document,language+' detached source');
    const crlf=createCodeEditor(host,{session,value:source.replaceAll('\n','\r\n'),label:language,onChange:value=>emitted=value});
    const cr=crlf.view;
    const first=session.document;
    await first.blob('text/plain').arrayBuffer();
    const target=cr.state.doc.line(29000);
    cr.dispatch({changes:[{from:0,insert:'Intro\r\n'},{from:target.from,to:target.to,insert:'Revised\r\nsection.'}]});
    check(emitted===cr.state.sliceDoc() && emitted.includes('Revised\r\nsection.'),language+' CRLF edits');
    cr.dispatch({changes:{from:cr.state.doc.line(500).to,insert:' Δ😀漢字'}});
    const snapshot=session.document.blob('text/plain');
    check(snapshot.type==='text/plain' && await snapshot.text()===cr.state.sliceDoc(),language+' snapshot bytes');
    check(await first.blob('').text()===first.value,language+' earlier snapshot changed');
    crlf.dispose();host.remove();
 }
 check((await languageTools('typst')).media.reference('demo.mp4','video/mp4')==='#link("demo.mp4")[demo.mp4]','Video insertion');
 for(const [id,expected] of Object.entries({
    latex:'\\includegraphics{plot.png}',markdown:'![](plot.png)',css:'url("plot.png")',
    typst:'#image("plot.png")',html:'<img src="plot.png" alt="">'
 })){
    const media=(await languageTools(id)).media;
    check(media.reference('plot.png','image/png')===expected,'Image insertion '+id);
 }
 check(!(await languageTools('json')).media,'Media unavailable in JSON');
 const project=new Map(['paper/main.tex','paper/a/part.tex','paper/b/part.tex'].map(name=>[name,new Blob()]));
 const text=new Blob([['SyncTeX Version:1','Input:1:/build/./paper/main.tex','Input:2:/build/paper/a/part.tex','Unit:1','Magnification:1000','Content:','{1','x2,7:65536,65536','x2,7:131072,65536','}1','Input:3:/build/paper/b/part.tex','{2','x3,7:65536,65536','}2','Postamble:'].join('\n')]);
 const compressed=await new Response(text.stream().pipeThrough(new CompressionStream('gzip'))).blob();
 for(const blob of [text,compressed]){
 const input={main:'paper/main.tex',files:project,geometry:{count:2},output:{assets:[{name:'main.synctex',blob}]}};
 const index=new OutputIndex(await tools.sourceMap(input));
 check(index.forward('paper/a/part.tex',7,2)?.page===1,'Nested forward SyncTeX');
 check(index.reverse(2,1,1)?.path==='paper/b/part.tex','Nested reverse SyncTeX');
 check(!index.forward('part.tex',7,1),'Ambiguous basename');
 check(!(await tools.sourceMap({...input,main:'paper/other.tex'})).length,'Wrong main document');
 }
 const files=new Map([['main.tex','\\section{Results}\n\\cite{paper}\n\\input{methods}'],['refs.bib','@article{paper, title={Test}}'],['methods.tex','Methods']]);
 const workspace={paths:()=>files.keys(),current:()=>true,read:async path=>({path,original:files.get(path)})};
 const doc=Text.of(files.get('main.tex').split('\n'));
 check(symbols('main.tex',doc.iterLines(),tools.outline)[0]?.name==='Results','Outline');
 for(const [line,file] of [[2,'refs.bib'],[3,'methods.tex']]){
     const results=await projectTargets(workspace,'main.tex',tools,doc,doc.line(line).from+2);
     check(results[0]?.path===file,'Jump to '+file);
 }
 for (const [prefix,label] of [['\\cite{p','paper'],['\\input{m','methods.tex']]){
    const state=EditorState.create({doc:prefix});
    const result=await projectCompletion(new CompletionContext(state,prefix.length,true),'main.tex',tools,workspace);
    check(result?.options.some(o=>o.label===label),'Completion '+label);
 }
 for(const [id,code] of Object.entries({json:'{"a":1}',html:'<p>x</p>',javascript:'const a=0',typescript:'const a:number=1',css:'a{color:red}',yaml:'x: 1'})){
    const formatted=await (await languageTools(id)).format(code);
    check(formatted.includes('\n'),'Format '+id);
 }
 await fetch('/result',{method:'POST',body:'OK'});
}catch(error){await fetch('/result',{method:'POST',body:error.stack||String(error)})}
`;
const { outputFiles } = await build({
    absWorkingDir: root,
    stdin: { contents: source, resolveDir: root },
    write: false,
    bundle: true,
    platform: 'browser',
    format: 'esm',
    target: 'es2022',
    plugins: [sharedCorePlugin(root)],
});
await runBrowserPage(
    `<!doctype html><style>${await loadStylesheet('src/styles/shared/variables.css', 'src/styles/shared/themes.css', 'src/styles/shared/code-editor.css')}</style><body><script type="module" src="/src/editor-languages.js"></script>`,
    {
        timeout: 90000,
        assets: [
            '/vendor/perl/texcount.pl',
            '/vendor/typstyle-wasm-bundler/typstyle_wasm_bg.wasm',
            '/vendor/ruff-wasm-web/ruff_wasm_bg.wasm',
            '/vendor/texfmt/tex_fmt.js',
            '/vendor/texfmt/tex_fmt_bg.wasm',
            ...(
                await Promise.all(
                    ['webperl', 'typst', 'grammars'].map(async (folder) =>
                        (
                            await readdir(`${root}app/vendor/${folder}`, { recursive: true })
                        ).map((name) => `/vendor/${folder}/${name.replaceAll('\\', '/')}`),
                    ),
                )
            ).flat(),
        ],
        modules: new Map([['/src/editor-languages.js', outputFiles[0].text]]),
    },
);
console.log(
    'Editor grammars, outline, citation and path completion, navigation and formatting passed.',
);
