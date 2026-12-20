import assert from 'node:assert/strict';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { pathToFileURL } from 'node:url';
import { imageFixtures } from './image-fixtures.ts';
import fs, { mkdir, writeFile, rm, readdir } from 'node:fs/promises';
import { runLifecycleHostChecks } from './lifecycle-host.mjs';
import { runNativeHostChecks } from './native-host.mjs';
import { runAdvancedHostChecks } from './advanced-host.mjs';
import { runHistorySecurityHostChecks } from './history-security-host.mjs';

export async function runTuiHostChecks({jiti,sdk,dir,config,token,bytes,t}) {
 const {registerImageCommands:extension}=await jiti.import('../extensions/index.ts');
 const {executeImage}=await jiti.import('../src/execution.ts');
 const {newImageTaskId}=await jiti.import('../src/background/protocol.ts');
 const {itemOptions,selectItem}=await jiti.import('../src/tui-options.ts');
 const {createResultView}=await jiti.import('../src/result-view.ts');
 const host=await import(sdk);
 const {BorderedLoader,ExtensionSelectorComponent,ExtensionEditorComponent,initTheme}=host;
 const themeModule=await import(new URL('./modes/interactive/theme/theme.js',sdk));
 const tui=await jiti.import('@earendil-works/pi-tui');
 const {getKeybindings,visibleWidth,stripTerminalSequences,getCapabilities,setCapabilities,CURSOR_MARKER}=tui;
 const keybindings=getKeybindings();
 const display={terminal:{columns:80,rows:30},requestRender(){}};
 const originalFetch=globalThis.fetch;
 const capabilities=getCapabilities();
 const oldTheme=themeModule.theme;
 const reference=path.join(dir,'参考图.png');
 await writeFile(reference,bytes);
 initTheme('dark',false);
 const dark=themeModule.theme;
 const light=themeModule.getThemeByName('light');
 assert.ok(light);

 async function harness({modelKey='openai-flare-26',edit=false,providers=['openai'],choose,editor,custom,auth,draft='',confirm,extensionFactory=extension,controller}={}) {
  let handler,input,renderer,shutdown;
  const entries=[],notices=[],questions=[],editors=[],prefills=[],submissions=[];
  const records=new Map();
  // These tests drive the SDK UI against injected controller receipts; the process suite
  // verifies the real worker/IPC. This lets each native format reuse its precise fetch fixture.
  await extensionFactory({registerEntryRenderer(_type,fn){renderer=fn},registerCommand(_name,c){handler=c.handler},on(name,fn){if(name==='input')input=fn;if(name==='session_shutdown')shutdown=fn},appendEntry(type,data){entries.push({type,data})}}, {
   async submit(_agent,cwd,command,images,authorize,id=newImageTaskId(),signal){
    submissions.push(command);
    const result=await executeImage(command,images,cwd,authorize,signal,globalThis.fetch,id);
    const record={id,cwd,model:command.model,provider:command.provider,createdAt:Date.now(),phase:'succeeded',output:result.entries[0]};
    records.set(id,record);
    return record;
   },
   list:async()=>[...records.values()],status:async(_agent,_cwd,id)=>records.get(id),cancel:async()=>assert.fail('Unexpected cancellation'),
   ...controller,
  });
  const ctx={mode:'tui',cwd:dir,isIdle:()=>true,sessionManager:{getBranch:()=>entries.map(e=>({type:'custom',customType:e.type,data:e.data}))},modelRegistry:{
   getProvider(id){return id==='openai-codex'&&providers.includes('openai')?{baseUrl:'https://chatgpt.com/backend-api/codex'}:id==='qwen-token-plan-cn'&&providers.includes('qwen')?{baseUrl:'https://token-plan.cn-beijing.maas.aliyuncs.com/api/v1'}:undefined},
   getProviderAuthStatus(){return {configured:true}},
   getProviderAuth:auth??(async()=>({auth:{apiKey:token}})),
  },ui:{theme:dark,
   getEditorText(){return draft},
   setEditorText(text){draft=text;prefills.push(text)},
   confirm:confirm??(async()=>assert.fail('Unexpected confirmation')),
   notify(text,type){notices.push({text,type})},
   async select(title,options){
    questions.push({title,options});
    if(choose)return choose(title,options);
    if(title==='图片任务')return options[edit?1:0];
    if(title==='图片账户')return options.find(o=>o===config.providers.find(p=>p.id===config.models.find(m=>m.key===modelKey).provider).name);
    if(title==='图片模型'){
     const selected=config.models.find(m=>m.key===modelKey);
     const provider=config.providers.find(p=>p.id===selected.provider);
     return itemOptions(config.models.filter(m=>m.provider===provider.id&&m.enabled!==false),provider.defaultModel).find(o=>o.item.key===modelKey).label;
    }
    if(title.endsWith(' - 参数'))return options[0];
    return undefined;
   },
   async editor(title,prefill){editors.push({title,prefill});return editor?editor(title,prefill):title.startsWith('参考图')?reference:prefill||'离线测试图片'},
   custom:custom??(factory=>new Promise((resolve,reject)=>{
    let component;
    const done=value=>{component?.dispose?.();resolve(value)};
    try{component=factory(display,dark,keybindings,done)}catch(error){reject(error)}
   })),
  }};
  async function dispatch(args, ctx) {
   if(ctx.mode==='tui')return handler(args,ctx);
   const before=entries.length, noticeCount=notices.length;
   await handler(args, ctx);
   const id=/^Image task accepted: (\S+)/u.exec(notices[noticeCount]?.text)?.[1];
   if(id){
    assert.equal(entries.length,before,'Acceptance must not append a result');
    await handler(`status ${id}`,ctx);
   }
  }
  return {handler:dispatch,input,renderer,shutdown,ctx,entries,notices,questions,editors,prefills,submissions};
 }

 try {
  setCapabilities({images:null,trueColor:true,hyperlinks:true});
  // Use actual host components and keyboard handling, not a string-only mock.
  const models=config.models.filter(m=>m.provider==='openai');
  const options=itemOptions(models,config.providers.find(p=>p.id==='openai').defaultModel);
  await t.test('native model selectors: both accounts, complete positioning, keyboard, widths and themes',async()=>{
   for(const appearance of ['dark','light'])for(const provider of config.providers) {
    initTheme(appearance,false);
    const choices=itemOptions(config.models.filter(m=>m.provider===provider.id),provider.defaultModel);
    // Positions here deliberately verify default-first presentation and arrow-key movement.
    assert.equal(choices[0].item.key,provider.defaultModel);
    assert.equal(choices.filter(o=>o.label.includes('（默认）')).length,1);
    let selected,cancelled=0;
    const component=new ExtensionSelectorComponent('图片模型',choices.map(o=>o.label),value=>{selected=value},()=>cancelled++);
    for(const width of [24,40,80,120]) {
     const lines=component.render(width);
     assert.ok(lines.every(line=>visibleWidth(line)<=width));
     const joined=lines.map(stripTerminalSequences).join('\n').replace(/\s/g,'');
     for(const option of choices){assert.ok(option.item.description);assert.ok(joined.includes(option.label.replace(/\s/g,'')))}
     assert.doesNotMatch(joined,/[·•]/);
     assert.ok(lines.join('').includes(themeModule.theme.fg('accent','→ ')));
    }
    component.handleInput('\x1b[B');component.handleInput('\r');
    assert.equal(selected,choices[1].label);
    component.handleInput('\x1b[A');component.handleInput('\r');
    assert.equal(selected,choices[0].label);
    component.handleInput('\x1b');assert.equal(cancelled,1);
    component.dispose();
   }
  });
  initTheme('dark',false);
  let submitted,cancelled=0;
  const editor=new ExtensionEditorComponent(display,keybindings,'图片提示词','中文 cat',value=>{submitted=value},()=>cancelled++);
  editor.focused=true;
  for(const width of [24,40,80,120]) {
   const lines=editor.render(width);
   assert.ok(lines.every(line=>visibleWidth(line)<=width));
   assert.ok(lines.some(line=>line.includes(CURSOR_MARKER)),'Focused editor preserves IME cursor marker');
  }
  editor.handleInput('\r');assert.equal(submitted,'中文 cat');
  editor.handleInput('\x1b');assert.equal(cancelled,1);
  editor.focused=false;assert.equal(editor.focused,false);

  // Real host selection through the plugin's label -> object mapping.
  for(let index=0;index<options.length;index++) {
   const selected=await selectItem({ui:{select:async(title,labels)=>new Promise(resolve=>{
    const component=new ExtensionSelectorComponent(title,labels,resolve,()=>resolve(undefined));
    for(let n=0;n<index;n++)component.handleInput('\x1b[B');
    component.handleInput('\r');component.dispose();
   })}},'图片模型',models,'openai-flare-26');
   assert.equal(selected.key,options[index].item.key);
  }

  await t.test('native parameter menus preserve keyboard edits/defaults and nested Escape in both themes',async()=>{
   const {selectParameters,parameterItems,policyLabel}=await jiti.import('../src/tui-options.ts');
   const model=config.models.find(m=>m.key==='openai-flare-26');
   for(const appearance of ['dark','light']) {
    initTheme(appearance,false);
    const actions=['size','1536x1024','quality','max','complexity','low','quality',undefined,'submit'];
    let index=0;
    const result=await selectParameters({ui:{select:async(title,labels)=>new Promise(resolve=>{
     const action=actions[index++];
     const values={size:index>2?'1536x1024':'auto',quality:index>4?'max':'auto',complexity:index>6?'low':'high'};
     const target=action===undefined?undefined:title.endsWith(' - 参数')
      ?parameterItems(model,'generate',values).find(o=>o.key===action).name
      :policyLabel(title==='尺寸'?model.size.generate:title==='画质'?model.quality:model.complexity,action);
     const component=new ExtensionSelectorComponent(title,labels,resolve,()=>resolve(undefined));
     for(const width of [24,40,80,120])assert.ok(component.render(width).every(line=>visibleWidth(line)<=width));
     if(target===undefined)component.handleInput('\x1b');
     else {
      const selected=labels.indexOf(target);assert.ok(selected>=0,target);
      for(let n=0;n<selected;n++)component.handleInput('\x1b[B');
      component.handleInput('\r');
     }
     component.dispose();
    })}},model,'generate');
    assert.equal(index,actions.length);assert.deepEqual(result,{size:'1536x1024',quality:'max',complexity:'low',outputFormat:'png',background:'auto'});
   }
   initTheme('dark',false);
  });

  await t.test('native output/background controls filter both selection orders, preserve values and Escape at all widths',async()=>{
   const {selectParameters,parameterItems,policyLabel}=await jiti.import('../src/tui-options.ts');
   for(const appearance of ['dark','light'])for(const task of ['generate','edit'])for(const jpegFirst of [true,false]) {
    initTheme(appearance,false);
    const model=config.models.find(m=>m.key==='openai-flare-26');
    const actions=jpegFirst
     ?['outputFormat','jpeg','background','opaque','background',undefined,'submit']
     :['background','transparent','outputFormat','webp','outputFormat',undefined,'submit'];
    let index=0;
    const values={size:'auto',quality:'auto',complexity:'high',outputFormat:'png',background:'auto'};
    const result=await selectParameters({ui:{select:async(title,labels)=>new Promise(resolve=>{
     const action=actions[index++];
     const menu=title.endsWith(' - 参数');
     if(menu) {
      assert.equal(labels[0],task==='edit'?'开始编辑':'开始生成');
      assert.deepEqual(labels,parameterItems(model,task,values).map(o=>o.name));
     }
     const key=title==='背景'?'background':'outputFormat';
     if(!menu&&values.outputFormat==='jpeg')assert.ok(!labels.includes(policyLabel(model.background,'transparent')));
     if(!menu&&values.background==='transparent')assert.ok(!labels.includes(policyLabel(model.outputFormat,'jpeg')));
     const target=action===undefined?undefined:menu?parameterItems(model,task,values).find(o=>o.key===action).name:policyLabel(model[key],action);
     const component=new ExtensionSelectorComponent(title,labels,resolve,()=>resolve(undefined));
     for(const width of [24,40,80,120]) {
      const lines=component.render(width);assert.ok(lines.every(line=>visibleWidth(line)<=width));
      assert.doesNotMatch(lines.map(stripTerminalSequences).join(''),/[·•]/);
     }
     if(target===undefined)component.handleInput('\x1b');
     else {
      const at=labels.indexOf(target);assert.ok(at>=0,target);
      for(let n=0;n<at;n++)component.handleInput('\x1b[B');
      if(!menu)values[key]=action;
      component.handleInput('\r');
     }
     component.dispose();
    })}},model,task);
    assert.equal(index,actions.length);assert.deepEqual(result,values);
    assert.equal(result.outputFormat,jpegFirst?'jpeg':'webp');assert.equal(result.background,jpegFirst?'opaque':'transparent');
   }
   for(const model of config.models) {
    const values={size:model.size.generate.default};
    const items=parameterItems(model,'generate',values);
    assert.equal(items.some(o=>o.key==='outputFormat'),!!model.outputFormat);
    assert.equal(items.some(o=>o.key==='background'),!!model.background);
   }
   initTheme('dark',false);
  });

  // All real catalog models complete TUI generation and reference editing, offline.
  for(const model of config.models.filter(m=>m.enabled!==false))for(const edit of [false,true]) {
   const calls=[];
   globalThis.fetch=async(url,request)=>{
    calls.push({url:String(url),request});
    if(request.method==='POST') {
     const body=JSON.parse(request.body);
     assert.equal(body.model,model.id);
     if(model.provider==='openai') {
      assert.equal(body.complexity,model.complexity?.default);
      assert.equal(body.quality,model.quality.default);
      assert.equal(body.background,model.background?.default??'auto');
      assert.equal(body.output_format,undefined);
      assert.equal(!!body.images,edit);
      if(edit)assert.equal(body.images.length,16);
      return Response.json({data:[{b64_json:bytes.toString('base64')}]});
     }
     return Response.json({output:{choices:[{message:{content:[{image:'https://cdn.example.test/offline.png'}]}}]}});
    }
    return new Response(bytes,{headers:{'content-type':'image/png'}});
   };
   const h=await harness({modelKey:model.key,edit,providers:[model.provider],
    editor:(title,prefill)=>title.startsWith('参考图')?Array(model.provider==='openai'?16:1).fill(reference).join('\n'):prefill});
   await h.handler('预填中文 prompt',h.ctx);
   assert.equal(h.entries.length,1,JSON.stringify(h.notices));
   assert.equal(h.entries[0].data.model,model.id);
   assert.equal(h.entries[0].data.prompt,'预填中文 prompt');
   assert.deepEqual(h.notices,[{text:'已保存 1 张图片',type:'info'}]);
   assert.equal(h.questions[0].title,'图片任务');
   assert.equal(h.editors[0].prefill,'预填中文 prompt');
   assert.equal(h.questions.some(q=>q.title==='图片账户'),false);
   assert.equal(h.editors.some(q=>q.title.startsWith('参考图')),edit);
   assert.equal(calls.length,model.provider==='openai'?1:2);
   assert.equal(h.notices.at(-1).text,'已保存 1 张图片');
   const view=createResultView(h.entries[0].data,dark,model.name);
   for(const width of [24,40,80,120])assert.ok(view.render(width).every(line=>visibleWidth(line)<=width));
  }

  // Excess references fail in the real wizard before auth, loader or transport.
  globalThis.fetch=async()=>assert.fail('Invalid references sent a request');
  const excess=await harness({edit:true,auth:async()=>assert.fail('Invalid references resolved credentials'),
   editor:(title,prefill)=>title.startsWith('参考图')?Array(17).fill(reference).join('\n'):prefill,
   custom:()=>assert.fail('Invalid references opened the loader')});
  await excess.handler('offline edit',excess.ctx);
  assert.equal(excess.entries.length,0);
  assert.equal(excess.notices.at(-1).type,'error');
  assert.match(excess.notices.at(-1).text,/at most 16/);
  // Encoded-length validation also guards direct runtime entry before auth/fetch.
  const {generateAndSave}=await jiti.import('../src/runtime.ts');
  const {resolveImageCommand}=await jiti.import('../src/command.ts');
  const restricted=structuredClone(config);
  const restrictedModel=restricted.models.find(m=>m.key==='openai-flare-26');
  restrictedModel.inputImages.maxDataUrlLength=1;
  const restrictedCommand=resolveImageCommand({prompt:'offline',help:false},restrictedModel,1,restricted);
  await assert.rejects(generateAndSave(restricted,restrictedCommand,[{mimeType:'image/png',data:bytes.toString('base64')}],dir,
   async()=>assert.fail('Oversized data URL resolved credentials'),new AbortController().signal),/data URL.*character limit/);

  await t.test('TUI output choices reach generation/edit through SDK, save real formats and reload previews',async()=>{
   const {readGeneratedImage}=await jiti.import('../src/image-files.ts');
   try {
   for(const model of config.models.filter(m=>m.outputFormat))for(const edit of [false,true])for(const [format,fixture] of Object.entries(imageFixtures)) {
    let requests=0,menu=0;
    globalThis.fetch=async(url,init)=>{
     requests++;const body=JSON.parse(init.body);
     assert.equal(body.model,model.id);assert.ok(String(url).endsWith(edit?'/edits':'/generations'));
     assert.equal(body.output_format,format==='png'?undefined:format);
     assert.equal(body.background,format==='jpeg'?'opaque':'transparent');
     return Response.json({output_format:format,data:[{b64_json:fixture.data}]});
    };
    const h=await harness({modelKey:model.key,edit,choose:(title,labels)=>{
     if(title==='图片任务')return labels[edit?1:0];
     if(title==='图片模型')return itemOptions(config.models.filter(m=>m.provider==='openai'),'openai-flare-26').find(o=>o.item.key===model.key).label;
     if(title.endsWith(' - 参数'))return labels[++menu===1?labels.findIndex(l=>l.startsWith('输出格式：')):menu===2?labels.findIndex(l=>l.startsWith('背景：')):0];
     if(title==='输出格式')return labels.find(l=>l===(format==='png'?'PNG（默认）':format==='jpeg'?'JPEG':'WebP'));
     if(title==='背景')return labels.find(l=>l===(format==='jpeg'?'不透明':'透明'));
     assert.fail(title);
    }});
    // TUI still treats option-looking prefill as prompt, not RPC flags.
    await h.handler('--format=jpeg 是完整提示词',h.ctx);
    assert.equal(requests,1);assert.equal(h.entries.length,1,JSON.stringify(h.notices));
    const entry=JSON.parse(JSON.stringify(h.entries[0].data));
    assert.equal(entry.prompt,'--format=jpeg 是完整提示词');
    assert.equal(entry.mimeType,fixture.mimeType);assert.equal(path.extname(entry.path),`.${fixture.extension}`);
    assert.deepEqual(await readGeneratedImage(entry.path,entry.mimeType),{data:fixture.data,mimeType:fixture.mimeType});
    for(const appearance of ['dark','light'])for(const images of [null,'iterm2','kitty']) {
     initTheme(appearance,false);setCapabilities({images,trueColor:true,hyperlinks:true});
     const result=h.renderer({data:entry},{},themeModule.theme);
     for(const width of [24,40,80,120]) {
      const lines=result.render(width);
      // OSC 1337 carries base64, not printable columns; visibleWidth is a text-only helper.
      assert.ok(lines.every(l=>l.includes('\x1b]1337;File=')||l.includes('\x1b_G')||visibleWidth(l)<=width),`${format}/${images}/${width}`);
      if(images==='iterm2') {
       const columns=Number(lines.join('').match(/;width=(\d+);/)[1]);
       assert.ok(columns>0&&columns<=Math.min(width-2,72)); // height cap can reduce width
      }
      const plain=lines.map(stripTerminalSequences).join('');
      assert.ok(plain.includes(pathToFileURL(entry.path).href));assert.doesNotMatch(plain,/图片预览不可用/);
      if(images==='iterm2')assert.ok(lines.join('').includes(fixture.data));
      else if(!images)assert.match(plain,/当前终端不支持图片预览/);
      else if(format==='png')assert.match(lines.join(''),/\x1b_G/);
      else if(!lines.join('').includes('\x1b_G')) {
       assert.match(plain,/\[Image:/); // native fallback truncates long filename before MIME at narrow widths
       assert.ok(result.render(1000).map(stripTerminalSequences).join('').includes(fixture.mimeType));
      }
      result.invalidate();
     }
    }
   }
   } finally {setCapabilities({images:null,trueColor:true,hyperlinks:true});initTheme('dark',false)}
  });

  await t.test('invalid output parameters fail before RPC credential lookup, direct runtime auth and HTTP',async()=>{
   const model=config.models.find(m=>m.key==='openai-flare-26');
   const valid=resolveImageCommand({prompt:'offline',help:false},model,0,config);
   globalThis.fetch=async()=>assert.fail('Invalid parameters fetched');
   for(const values of [{outputFormat:'jpeg',background:'transparent'},{outputFormat:'gif'},{background:'white'}]) {
    await assert.rejects(generateAndSave(config,{...valid,...values},[],dir,async()=>assert.fail('Invalid output resolved auth'),new AbortController().signal),/--format|--background/);
   }
   for(const text of ['openai-flare-26 --format jpeg --background transparent cat','wan --format png cat','wan-pro --background auto cat','openai --format jpeg cat']) {
    const h=await harness({auth:async()=>assert.fail('Invalid RPC output resolved auth')});
    h.ctx.modelRegistry.getProvider=()=>assert.fail('Invalid explicit RPC output looked up account');
    await h.handler(text,{...h.ctx,mode:'rpc'});
    assert.equal(h.entries.length,0);assert.equal(h.notices.at(-1).type,'error');
    assert.match(h.notices.at(-1).text,/not supported|transparent.*jpeg/);
   }
   const provider=config.providers.find(p=>p.id==='openai');
   const {createRuntimeImagesModels}=await jiti.import('../src/runtime.ts');
   const models=createRuntimeImagesModels(config,provider,'https://chatgpt.com/backend-api/codex');
   const runtimeModel=models.getModelOfType('image',provider.id,model.id);
   const invalid=await models.generateImages(runtimeModel,{input:[{type:'text',text:'offline'}]},{apiKey:token,metadata:{size:'auto',outputFormat:'jpeg',background:'transparent'}});
   assert.equal(invalid.stopReason,'error');assert.match(invalid.errorMessage,/transparent.*jpeg/);
   const malformed=await models.generateImages(runtimeModel,{input:[{type:'text',text:'offline'}]},{apiKey:token,metadata:{size:'auto',outputFormat:42}});
   assert.equal(malformed.stopReason,'error');assert.match(malformed.errorMessage,/--format/);
  });

  await t.test('RPC format options keep notification/path protocol, while mismatches publish no entries or retries',async()=>{
   for(const [format,fixture] of Object.entries(imageFixtures)) {
    let calls=0;
    globalThis.fetch=async(_url,init)=>{
     calls++;const body=JSON.parse(init.body);assert.equal(body.output_format,format==='png'?undefined:format);
     assert.equal(body.background,'opaque');return Response.json({data:[{b64_json:fixture.data}]});
    };
    const h=await harness();await h.handler(`openai-flare-26 --format=${format} --background opaque -- RPC 图片`,{...h.ctx,mode:'rpc'});
    assert.equal(calls,1);assert.equal(h.entries.length,1,JSON.stringify(h.notices));
    assert.equal(h.entries[0].data.mimeType,fixture.mimeType);assert.equal(path.extname(h.entries[0].data.path),`.${fixture.extension}`);
    assert.match(h.notices.at(-1).text,/^Saved 1 image\(s\):/);assert.ok(h.notices.at(-1).text.includes(h.entries[0].data.path));
   }
   const outputDirectory=path.join(dir,'.pi','generated-images');
   const filesBefore=(await readdir(outputDirectory)).sort();
   let calls=0;globalThis.fetch=async()=>{calls++;return Response.json({data:[{b64_json:imageFixtures.png.data}]})};
   const mismatch=await harness();await mismatch.handler('openai-flare-26 --format jpeg cat',{...mismatch.ctx,mode:'rpc'});
   assert.equal(calls,1);assert.equal(mismatch.entries.length,0);assert.match(mismatch.notices.at(-1).text,/returned png instead of requested jpeg/);
   assert.deepEqual((await readdir(outputDirectory)).sort(),filesBefore);
  });

  // Multi-account selection still maps to the selected provider; cancelling sends nothing.
  globalThis.fetch=async()=>assert.fail('A cancelled UI sent a request');
  const multi=await harness({providers:['openai','qwen'],choose:(title,labels)=>title==='图片任务'?labels[0]:title==='图片账户'?labels.find(l=>l===config.providers.find(p=>p.id==='qwen').name):undefined});
  await multi.handler('',multi.ctx);
  assert.equal(multi.questions.filter(q=>q.title==='图片账户').length,1);
  assert.ok(multi.questions.find(q=>q.title==='图片模型').options.every(o=>o.startsWith('Wan')));
  assert.equal(multi.entries.length,0);

  // Every blocking step supports Escape; no credentials or network calls are made.
  for(const cancelAt of ['task','prompt','model','references','parameters']) {
   const h=await harness({edit:true,auth:async()=>assert.fail('Cancel resolved credentials'),
    choose(title,labels){
     if(title==='图片任务')return cancelAt==='task'?undefined:labels[1];
     if(title==='图片模型')return cancelAt==='model'?undefined:labels[0];
     if(title.endsWith(' - 参数'))return undefined;
     assert.fail(title);
    },editor(title,prefill){
     if(title.startsWith('参考图'))return cancelAt==='references'?undefined:reference;
     return cancelAt==='prompt'?undefined:prefill||'edit';
    }});
   await h.handler('',h.ctx);
   assert.equal(h.entries.length,0);
   assert.equal(h.notices.at(-1).text,'已取消图片生成');
  }
  const empty=await harness({editor:()=>''});await empty.handler('',empty.ctx);
  assert.equal(empty.notices.at(-1).type,'error');assert.match(empty.notices.at(-1).text,/不能为空/);
  const noAccount=await harness({providers:[]});await noAccount.handler('',noAccount.ctx);
  assert.ok(noAccount.notices.some(n=>n.text.includes('尚未配置')));
  assert.ok(noAccount.questions.some(q=>q.title==='图片账户设置'));
  const settings=await harness();await settings.handler('--settings',settings.ctx);
  assert.equal(settings.questions[0].title,'图片账户设置');
  assert.equal(settings.editors.length,0);
  await t.test('account settings use the native selector and Escape without credentials or network',async()=>{
   const h=await harness({providers:['openai','qwen'],auth:async()=>assert.fail('Settings resolved credentials'),choose:(title,labels)=>new Promise(resolve=>{
    assert.equal(title,'图片账户设置');assert.doesNotMatch(labels.join(''),/[·•]/);
    for(const appearance of ['dark','light']) {
     initTheme(appearance,false);
     const component=new ExtensionSelectorComponent(title,labels,resolve,()=>resolve(undefined));
     for(const width of [24,40,80,120])assert.ok(component.render(width).every(line=>visibleWidth(line)<=width));
     component.handleInput('\x1b');component.dispose();
    }
   })});
   await h.handler('--settings',h.ctx);assert.equal(h.entries.length,0);assert.equal(h.editors.length,0);
   initTheme('dark',false);
  });
  await t.test('OpenAI settings hand off login through the editor, never credentials or an agent turn',async()=>{
   for(const configured of [false,true]) {
    const h=await harness({auth:async()=>assert.fail('Settings resolved credentials'),choose:(title,labels)=>labels[0]});
    h.ctx.modelRegistry.getProviderAuthStatus=()=>({configured});
    await h.handler('--settings',h.ctx);
    assert.deepEqual(h.prefills,['/login openai-codex']);
    assert.equal(h.questions.length,2);
    assert.match(h.questions[1].title,configured?/已有 Pi provider：openai-codex/:/未配置/);
    assert.match(h.notices.at(-1).text,/按 Enter/);
    assert.equal(h.entries.length,0);assert.equal(h.editors.length,0);
   }
   // The no-account wizard exits after preparing login instead of prompting/generating.
   const wizard=await harness({choose:(_title,labels)=>labels[0],auth:async()=>assert.fail('Wizard resolved credentials')});
   wizard.ctx.modelRegistry.getProviderAuthStatus=()=>({configured:false});
   await wizard.handler('保留到下次生成的提示词',wizard.ctx);
   assert.deepEqual(wizard.prefills,['/login openai-codex']);
   assert.equal(wizard.questions.some(q=>q.title==='图片任务'),false);
   assert.equal(wizard.notices.filter(n=>n.type==='warning').length,1);
   // A later invocation uses the newly configured provider without /reload.
   wizard.ctx.modelRegistry.getProviderAuthStatus=()=>({configured:true});
   wizard.ctx.ui.select=async()=>undefined;
   await wizard.handler('',wizard.ctx);
   assert.equal(wizard.notices.at(-1).text,'已取消图片生成');
  });
  await t.test('OpenAI login protects drafts and handles cancellation and missing providers',async()=>{
   for(const allow of [false,true]) {
    let confirmations=0,steps=0;
    const h=await harness({draft:'未提交的草稿',confirm:async()=>{confirmations++;return allow},
     choose:(_title,labels)=>++steps<=2?labels[0]:undefined});
    await h.handler('--settings',h.ctx);
    assert.equal(confirmations,1);
    assert.deepEqual(h.prefills,allow?['/login openai-codex']:[]);
    assert.equal(h.ctx.ui.getEditorText(),allow?'/login openai-codex':'未提交的草稿');
   }
   let steps=0;
   const missing=await harness({providers:[],choose:(_title,labels)=>++steps<=2?labels[0]:undefined});
   await missing.handler('--settings',missing.ctx);
   assert.deepEqual(missing.prefills,[]);
   assert.match(missing.questions[1].title,/未注册 Pi provider/);
   assert.match(missing.notices.at(-1).text,/当前 Pi 未注册 openai-codex/);
   const cancel=await harness({choose:(title,labels)=>title==='图片账户设置'?labels[0]:undefined});
   await cancel.handler('--settings',cancel.ctx);
   assert.deepEqual(cancel.prefills,[]);assert.deepEqual(cancel.notices,[]);
  });
  await t.test('settings distinguish credential paths and refresh status without reading tokens',async()=>{
   const paths=await harness({choose:(_title,labels)=>labels.at(-1)});
   await paths.handler('--settings',paths.ctx);
   const text=paths.notices.at(-1).text;
   assert.ok(text.includes(`Pi provider 登录凭据：${path.join(dir,'auth.json')}`));
   assert.ok(text.includes(`图片专用 Key（仅千问）：${path.join(dir,'pi-image-generation','auth.json')}`));
   assert.match(text,/明文/);assert.doesNotMatch(text,/signature/);
   let configured=false,step=0;
   const h=await harness({auth:async()=>assert.fail('Status resolved credentials'),choose:(title,labels)=>{
    if(title==='图片账户设置')return labels[0];
    if(++step===1)return labels.find(label=>label.startsWith('查看认证说明'));
    if(step===2){configured=true;return labels.find(label=>label==='刷新账户状态')}
    return undefined;
   }});
   h.ctx.modelRegistry.getProviderAuthStatus=()=>({configured});
   await h.handler('--settings',h.ctx);
   assert.match(h.notices[0].text,/认证入口：\/login openai-codex/);
   assert.match(h.notices[0].text,/不会直接读取 Codex CLI/);
   assert.match(h.questions.at(-1).title,/已有 Pi provider：openai-codex/);
   assert.deepEqual(h.prefills,[]);
  });
  await t.test('native OpenAI account actions wrap and cancel in both themes',async()=>{
   const h=await harness({choose:(title,labels)=>{
    if(title==='图片账户设置')return labels[0];
    return new Promise(resolve=>{
     for(const appearance of ['dark','light']) {
      initTheme(appearance,false);
      const component=new ExtensionSelectorComponent(title,labels,resolve,()=>resolve(undefined));
      for(const width of [24,40,80,120])assert.ok(component.render(width).every(line=>visibleWidth(line)<=width));
      component.handleInput('\x1b');component.dispose();
     }
    });
   }});
   await h.handler('--settings',h.ctx);
   assert.equal(h.questions.length,2);assert.deepEqual(h.prefills,[]);
   initTheme('dark',false);
  });
  const notIdle=await harness();await notIdle.handler('',{...notIdle.ctx,isIdle:()=>false});
  assert.equal(notIdle.notices[0].type,'warning');assert.equal(notIdle.questions.length,0);

  function captureLoader(test, theme) {
   const shown=Promise.withResolvers(), closed=Promise.withResolvers();
   return {shown:shown.promise,closed:closed.promise,custom:factory=>new Promise(resolve=>{
    const loader=factory(display,theme,keybindings,value=>{loader.dispose();closed.resolve();resolve(value)});
    test.after(()=>loader.dispose());
    shown.resolve(loader);
   })};
  }

  await t.test('Escape before the loader submits never starts a worker', {timeout:5000}, async()=>{
   let submissions=0;
   const h=await harness({controller:{submit:async()=>{submissions++;throw new Error('Unexpected submission')}},custom:factory=>new Promise(resolve=>{
    const loader=factory(display,dark,keybindings,value=>{loader.dispose();resolve(value)});
    loader.handleInput('\x1b');
   })});
   await h.handler('离线测试',h.ctx);
   assert.equal(submissions,0);
   assert.deepEqual(h.entries,[]);
   assert.equal(h.notices.some(n=>n.type==='error'),false);
  });

  await t.test('original bordered loader for generate and edit, and Escape racing acceptance', {timeout:5000}, async test=>{
   for(const theme of [dark,light])for(const edit of [false,true]) {
    const dialog=captureLoader(test,theme);
    const entered=Promise.withResolvers(), receipt=Promise.withResolvers();
    const task={id:newImageTaskId(),phase:'accepted'};
    const cancelled=[];
    const h=await harness({edit,custom:dialog.custom,controller:{
     submit(_agent,_cwd,command,images,_authorize,_id,lifetime,escape){
      entered.resolve({command,images,lifetime,escape});
      return receipt.promise;
     },
     status:async()=>assert.fail('Escape before acceptance must not poll'),
     cancel:async(_agent,cwd,id)=>cancelled.push({cwd,id}),
    }});
    const running=h.handler('离线测试',h.ctx);
    const loader=await dialog.shown;
    const {command,images,lifetime,escape}=await entered.promise;
    assert.ok(loader instanceof BorderedLoader);
    assert.deepEqual(command.referencePaths,edit?[reference]:undefined);
    assert.deepEqual(images,[],'Reference paths, not image bytes, cross the handoff');
    const baseline=new BorderedLoader(display,theme,edit?'正在编辑：GPT Image 2.6 Flare':'正在生成：GPT Image 2.6 Flare');
    try {
     for(const width of [24,40,80,120]) {
      const lines=loader.render(width);
      assert.ok(lines.every(line=>visibleWidth(line)<=width));
      assert.deepEqual(lines,baseline.render(width));
      loader.invalidate();
     }
    } finally {baseline.dispose()}
    loader.handleInput('\r'); // Only the native cancel binding exits the loader.
    assert.equal(escape.aborted,false);
    const questions=h.questions.length;
    await h.handler('',h.ctx);
    assert.equal(h.questions.length,questions);
    assert.match(h.notices.at(-1).text,/当前操作尚未结束/);
    loader.handleInput('\x1b');
    await dialog.closed;
    assert.equal(escape.aborted,true);assert.equal(lifetime.aborted,false);
    assert.deepEqual(cancelled,[]);
    receipt.resolve(task);
    await running;
    assert.deepEqual(cancelled,[{cwd:dir,id:task.id}]);
    assert.deepEqual(h.entries,[]);
    assert.match(h.notices.at(-1).text,/已请求取消/);
   }
  });

  for(const event of ['escape','shutdown'])await t.test(`${event} during status polling closes loader and suppresses late results`, {timeout:5000},async test=>{
   const dialog=captureLoader(test,dark);
   const statusEntered=Promise.withResolvers(), status=Promise.withResolvers();
   const task={id:newImageTaskId(),phase:'submitting'};
   const cancellations=[];
   const h=await harness({custom:dialog.custom,controller:{
    submit:async()=>task,
    status:async()=>{statusEntered.resolve();return status.promise},
    cancel:async(_agent,_cwd,id)=>cancellations.push(id),
   }});
   const running=h.handler('离线测试',h.ctx);
   const loader=await dialog.shown;
   await statusEntered.promise;
   assert.equal(h.notices.length,0);assert.equal(h.entries.length,0);
   if(event==='escape')loader.handleInput('\x1b');
   else h.shutdown();
   await dialog.closed;
   await running;
   status.resolve({...task,phase:'succeeded',output:{path:reference}});
   await new Promise(setImmediate);
   assert.deepEqual(h.entries,[]);
   assert.deepEqual(cancellations,event==='escape'?[task.id]:[]);
   assert.equal(h.notices.some(n=>n.type==='error'),false);
   if(event==='shutdown')assert.deepEqual(h.notices,[]);
  });

  await t.test('only user and RPC image input is handled, including attached images', async test=>{
   const submissions=[];
   const task={id:newImageTaskId(),phase:'cancelled'};
   const h=await harness({controller:{
    async submit(_agent,_cwd,command,images){
     submissions.push({prompt:command.prompt,images,modelKey:command.modelKey});
     return task;
    },
    status:async()=>task,
   }});
   test.after(h.shutdown);
   const images=[{type:'image',...imageFixtures.png}];
   const event={type:'input',text:'/image openai -- cat',images};
   assert.deepEqual(await h.input({...event,source:'extension'},h.ctx),{action:'continue'});
   assert.deepEqual(submissions,[]);
   assert.deepEqual(h.notices,[]);
   assert.deepEqual(h.entries,[]);

   assert.deepEqual(await h.input({...event,source:'interactive'},h.ctx),{action:'handled'});
   const rpc={...h.ctx,mode:'rpc'};
   assert.deepEqual(await h.input({...event,source:'rpc',images:undefined},rpc),{action:'handled'});
   await h.handler('openai -- registered',rpc);
   assert.deepEqual(submissions,[
    {prompt:'cat',images,modelKey:'openai'},
    {prompt:'cat',images:[],modelKey:'openai'},
    {prompt:'registered',images:[],modelKey:'openai'},
   ]);
  });

  for(const phase of ['failed','submission_unknown']) await t.test(`background ${phase} is shown once as a TUI error without resubmission`, {timeout:5000},async test=>{
   const id=newImageTaskId();
   const task={id,cwd:dir,phase:'accepted'};
   const statusIds=[];
   let submissions=0;
   const h=await harness({controller:{
    async submit(){
     submissions++;
     return task;
    },
    async status(_agent,cwd,taskId){
     assert.equal(cwd,dir);
     statusIds.push(taskId);
     return {...task,phase,detail:phase==='failed'?'离线执行失败':undefined};
    },
   }});
   test.after(h.shutdown);
   let expected=`${id} failed\n离线执行失败`;
   if(phase==='submission_unknown') {
    const outputDir=path.join(dir,'.pi','generated-images');
    await mkdir(outputDir,{recursive:true});
    const artifact=path.join(outputDir,`${id}-01.png`);
    await writeFile(artifact,Buffer.from(imageFixtures.png.data,'base64'));
    test.after(()=>rm(artifact));
    expected=`${id} submission_unknown\n提交结果不明；请检查供应商，不要换 ID 重发。\n可能已落盘（尚未校验）：${artifact}`;
   }
   await h.handler('离线测试',h.ctx);
   assert.deepEqual(h.notices,[{text:expected,type:'error'}]);
   assert.deepEqual(h.entries,[]);
   assert.equal(submissions,1);
   assert.deepEqual(statusIds,[id]);
  });

  await t.test('artifact lookup EACCES preserves the unknown submission status without publishing history', async test=>{
   const cwd=path.join(dir,'artifact-eacces');
   const outputDir=path.join(cwd,'.pi','generated-images');
   await mkdir(outputDir,{recursive:true});
   const opendir=fs.opendir;
   const lookup=test.mock.method(fs,'opendir',async (file,...args)=>{
    if(file===outputDir)throw Object.assign(new Error('fixture permission denied'),{code:'EACCES'});
    return opendir(file,...args);
   });
   syncBuiltinESMExports();
   test.after(()=>{
    lookup.mock.restore();
    syncBuiltinESMExports();
   });

   const id=newImageTaskId();
   const {registerImageCommands:extensionFactory}=await jiti.import('../extensions/index.ts');
   const h=await harness({extensionFactory,controller:{
    submit:async()=>assert.fail('Status query must not resubmit'),
    async status(_agent,project,taskId){
     assert.equal(project,cwd);
     assert.equal(taskId,id);
     return {id,cwd,phase:'submission_unknown',detail:'离线执行中断'};
    },
   }});
   test.after(h.shutdown);
   for(const mode of ['tui','rpc'])await h.handler(`status ${id}`,{...h.ctx,cwd,mode});
   const text=`${id} submission_unknown\n离线执行中断\n提交结果不明；请检查供应商，不要换 ID 重发。`;
   assert.deepEqual(h.notices,[{text,type:'error'},{text,type:'info'}]);
   assert.deepEqual(h.entries,[]);
   assert.deepEqual(lookup.mock.calls.map(call=>call.arguments[0]),[outputDir,outputDir]);
  });

  await t.test('an unreachable worker keeps the TUI polling the same task until a terminal state', {timeout:5000},async test=>{
   const task={id:newImageTaskId(),phase:'submitting'};
   const statusIds=[];
   const h=await harness({controller:{
    submit:async()=>task,
    async status(_agent,_cwd,id){
     statusIds.push(id);
     assert.ok(statusIds.length<=2);
     return {...task,phase:statusIds.length===1?'unreachable':'cancelled'};
    },
   }});
   test.after(h.shutdown);
   await h.handler('离线测试',h.ctx);
   assert.deepEqual(statusIds,[task.id,task.id]);
   assert.deepEqual(h.notices,[{text:`${task.id} cancelled`,type:'info'}]);
   assert.deepEqual(h.entries,[]);
  });

  await t.test('failed TUI polling retains the accepted ID and directs the user to status', {timeout:5000},async test=>{
   const task={id:newImageTaskId(),phase:'accepted'};
   let queries=0;
   const h=await harness({controller:{
    submit:async()=>task,
    async status(_agent,_cwd,id){
     assert.equal(id,task.id);
     queries++;
     if(queries===1)throw new Error('offline status failure');
     return {...task,phase:'submitting'};
    },
   }});
   test.after(h.shutdown);
   await h.handler('离线测试',h.ctx);
   assert.deepEqual(h.notices,[{
    text:`无法继续等待图片任务 ${task.id}；请用 /image status ${task.id} 查询，不要换 ID 重发。`,type:'error',
   }]);
   assert.deepEqual(h.entries,[]);
   assert.equal(queries,1);
   await h.handler(`status ${task.id}`,h.ctx);
   assert.equal(queries,2);
   assert.deepEqual(h.notices.at(-1),{text:`${task.id} submitting`,type:'info'});
  });

  await t.test('unconfirmed TUI cancellation keeps the task ID and does not claim cancellation', {timeout:5000},async test=>{
   const dialog=captureLoader(test,dark);
   const statusEntered=Promise.withResolvers(), status=Promise.withResolvers();
   const task={id:newImageTaskId(),phase:'accepted'};
   const cancellations=[];
   const h=await harness({custom:dialog.custom,controller:{
    submit:async()=>task,
    async status(){
     statusEntered.resolve();
     return status.promise;
    },
    async cancel(_agent,cwd,id){
     cancellations.push({cwd,id});
     throw new Error('离线取消失败');
    },
   }});
   test.after(()=>{
    h.shutdown();
    status.resolve(task);
   });
   const running=h.handler('离线测试',h.ctx);
   const loader=await dialog.shown;
   await statusEntered.promise;
   loader.handleInput('\x1b');
   await running;
   assert.deepEqual(cancellations,[{cwd:dir,id:task.id}]);
   assert.deepEqual(h.notices,[
    {text:'已退出图片生成等待；取消不会撤回服务商已收到的请求。',type:'info'},
    {text:`未确认取消 ${task.id}；请用 /image status ${task.id} 查询。\n离线取消失败`,type:'error'},
   ]);
   assert.deepEqual(h.entries,[]);
  });

  await runNativeHostChecks({t,harness,jiti,sdk,dir,token,config,themeModule});
  await runAdvancedHostChecks({t,harness,jiti,sdk,dir,token,config,themeModule,display,dark,keybindings});
  await runLifecycleHostChecks({t,jiti,dir});
  await runHistorySecurityHostChecks({t,jiti,sdk,dir,themeModule});

  // Errors are shown once, without credentials/prompt leaks or automatic retries.
  let failedCalls=0;
  globalThis.fetch=async()=>{failedCalls++;throw new Error('offline failure')};
  const failure=await harness();await failure.handler('PRIVATE_TUI_PROMPT',failure.ctx);
  assert.equal(failedCalls,1);assert.equal(failure.entries.length,0);
  assert.equal(failure.notices.at(-1).type,'error');
  assert.doesNotMatch(failure.notices.at(-1).text,/PRIVATE_TUI_PROMPT|signature/);
  await failure.handler('--help',failure.ctx);assert.equal(failure.notices.at(-1).type,'info');

  // RPC keeps its non-interactive syntax and ignores attachments on command dispatch.
  const rpcCalls=[];
  globalThis.fetch=async(_url,request)=>{rpcCalls.push(JSON.parse(request.body));return Response.json({data:[{b64_json:bytes.toString('base64')}]})};
  const rpc=await harness({custom:()=>assert.fail('RPC opened custom UI')});
  await rpc.handler('openai-flare-26 --complexity=low --quality=max cat',{...rpc.ctx,mode:'rpc'});
  assert.equal(rpcCalls[0].complexity,'low');assert.equal(rpcCalls[0].quality,'max');
  assert.equal(rpc.questions.length,0);assert.match(rpc.notices.at(-1).text,/^Saved 1 image\(s\):/);
  assert.doesNotMatch(rpc.notices.at(-1).text,/\x1b/);
  await rpc.handler('cat',{...rpc.ctx,mode:'rpc'});assert.equal(rpcCalls[1].model,'gpt-image-2.6-flare');
  const count=rpcCalls.length;await rpc.handler('',{...rpc.ctx,mode:'rpc'});assert.equal(rpcCalls.length,count);
  await rpc.handler('--settings',{...rpc.ctx,mode:'rpc'});assert.match(rpc.notices.at(-1).text,/TUI/);
  assert.deepEqual(await rpc.input({text:'not an image command'},rpc.ctx),{action:'continue'});

  // Re-render all result text with semantic tokens after a live theme change.
  const entry=rpc.entries[0].data;
  const mutable={fg:(color,text)=>dark.fg(color,text),underline:text=>dark.underline(text)};
  const view=createResultView(entry,mutable,'GPT Image 2.6 Flare');
  assert.ok(view.render(120).join('\n').includes(dark.fg('success','图片已生成')));
  mutable.fg=(color,text)=>light.fg(color,text);view.invalidate();
  const changed=view.render(120).join('\n');assert.ok(changed.includes(light.fg('success','图片已生成')));
  const plainChanged=changed.split('\n').map(line=>stripTerminalSequences(line).trimEnd()).join('');
  const url=pathToFileURL(entry.path).href;
  assert.equal(plainChanged.split(url).length-1,1);
  // A POSIX path is also a substring of its file URL; count the two renderings separately.
  assert.equal(plainChanged.replace(url,'').split(entry.path).length-1,1);
  assert.match(changed,/当前终端不支持图片预览/);
  await t.test('historical result paths, fallback and Kitty preview render in both themes and all widths',async()=>{
   const previewPath=path.join(dir,'.pi','generated-images','历史图片 空格 # 预览测试.png');
   const validPng=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jh9kAAAAASUVORK5CYII=','base64');
   const corruptPath=path.join(dir,'.pi','generated-images','损坏的历史图片.png');
   const missingPath=path.join(dir,'.pi','generated-images','已删除的历史图片.png');
   await writeFile(previewPath,validPng);await writeFile(corruptPath,'invalid image');
   try {
    for(const appearance of ['dark','light'])for(const images of [null,'kitty'])for(const filePath of [previewPath,corruptPath,missingPath]) {
     initTheme(appearance,false);setCapabilities({images,trueColor:true,hyperlinks:true});
     const historical=JSON.parse(JSON.stringify({...entry,path:filePath}));
     const result=rpc.renderer({data:historical},{},themeModule.theme);
     for(const width of [24,40,80,120]) {
      const lines=result.render(width);assert.ok(lines.every(line=>visibleWidth(line)<=width));
      const plain=lines.map(line=>stripTerminalSequences(line).trimEnd()).join('');
      // Soft wrapping can consume a separator space; the encoded URL must still round-trip exactly.
      assert.ok(plain.replace(/\s/g,'').includes(filePath.replace(/\s/g,'')));
      assert.doesNotMatch(plain,/[·•]/);
      if(filePath!==previewPath) {
       assert.match(plain,/图片预览不可用/);
       assert.ok(!plain.includes(pathToFileURL(filePath).href));assert.doesNotMatch(lines.join(''),/\x1b\]8;/);
      } else {
       assert.ok(plain.includes(pathToFileURL(filePath).href));
       if(images)assert.match(lines.join(''),/\x1b_G/);
       else assert.match(plain,/当前终端不支持图片预览/);
      }
      result.invalidate();
     }
    }
   } finally {await rm(previewPath);await rm(corruptPath);setCapabilities({images:null,trueColor:true,hyperlinks:true});initTheme('dark',false)}
  });
  console.log('TUI host checks executed (results above): native keyboard/focus, CJK wrapping at 24/40/80/120 columns, dark/light themes, all models generate/edit, account routing, wizard cancellation, busy/abort/late-result guards, RPC syntax and result refresh.');
 } finally {
  globalThis.fetch=originalFetch;
  setCapabilities(capabilities);
  themeModule.setThemeInstance(oldTheme);
 }
}
