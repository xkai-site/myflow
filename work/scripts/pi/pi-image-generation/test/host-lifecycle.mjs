import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { resolveSdkUrl, siblingEntry } from './sdk.ts';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mkdtemp, realpath, rm, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
const sdk = resolveSdkUrl({ candidate: process.argv[2], from: import.meta.url });
const hostRequire = createRequire(sdk);
const { createJiti } = hostRequire('jiti');
const jiti = createJiti(import.meta.url, { moduleCache:false, fsCache:false, alias: {
 '@earendil-works/pi-coding-agent':fileURLToPath(sdk),
 '@earendil-works/pi-ai':siblingEntry(sdk,'@earendil-works/pi-ai'),
 '@earendil-works/pi-tui':siblingEntry(sdk,'@earendil-works/pi-tui'),
}});
await test('installed Pi SDK offline integration and acceptance checks', async (t) => {
// The test profile must pass the credential path guard even if tmpdir() uses a system alias.
const dir=await mkdtemp(path.join(await realpath(tmpdir()),'image-host-'));
process.env.PI_CODING_AGENT_DIR=dir;
const originalFetch=globalThis.fetch;
globalThis.fetch=async()=>{throw new Error('Unexpected network request');};
try {
 const {readTestConfig}=await jiti.import('./config-helpers.ts');
 const {resolveImageCommand}=await jiti.import('../src/command.ts');
 const {itemOptions}=await jiti.import('../src/tui-options.ts');
 const {generateAndSave,createRuntimeImagesModels}=await jiti.import('../src/runtime.ts');
 const config=await readTestConfig();
 await t.test('Pi Token Plan Team CN registry auth works with the new chat gateway without changing the image endpoint', async()=>{
  const {ModelRegistry,ModelRuntime}=await import(sdk);
  const {getAccountStatus,resolveImageAuth}=await jiti.import('../src/credentials.ts');
  const runtime=await ModelRuntime.create({authPath:path.join(dir,'pi-auth.json'),modelsPath:null,
   modelsStorePath:path.join(dir,'models-store.json'),allowModelNetwork:false,refreshOnCreate:false});
  const registry=new ModelRegistry(runtime);
  const provider=config.providers.find(provider=>provider.id==='qwen');
  const id=provider.auth.fallbackProviderId;
  await runtime.setRuntimeApiKey(id,'offline-qwen-key');
  assert.equal(registry.getProvider(id).baseUrl,'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1');
  assert.equal((await getAccountStatus(provider,dir,registry,{})).configured,true);
  const auth=await resolveImageAuth(provider,dir,registry,{});
  assert.equal(auth.apiKey,'offline-qwen-key');
  assert.equal(auth.baseUrl,'https://token-plan.cn-beijing.maas.aliyuncs.com/api/v1');
 });
 await t.test('native Codex registry refreshes expired auth and projects only request credentials', async () => {
  const {ModelRegistry,ModelRuntime}=await import(sdk);
  const {resolveImageAuth}=await jiti.import('../src/credentials.ts');
  const authPath=path.join(dir,'codex-auth.json');
  const id='openai-codex';
  const account='synthetic-account';
  const access=`header.${Buffer.from(JSON.stringify({'https://api.openai.com/auth':{chatgpt_account_id:account}})).toString('base64')}.signature`;
  await writeFile(authPath,JSON.stringify({[id]:{type:'oauth',access:'fixture-expired',refresh:'fixture-old-refresh',expires:1}}));
  let refreshes=0;
  const blockedFetch=globalThis.fetch;
  globalThis.fetch=async (url,request)=>{
   assert.equal(String(url),'https://auth.openai.com/oauth/token');
   assert.equal(request.method,'POST');
   assert.equal(request.body.get('refresh_token'),'fixture-old-refresh');
   refreshes++;
   return Response.json({access_token:access,refresh_token:'fixture-rotated-refresh',expires_in:3600});
  };
  try {
   const runtime=await ModelRuntime.create({authPath,modelsPath:null,
    modelsStorePath:path.join(dir,'codex-models-store.json'),allowModelNetwork:false,refreshOnCreate:false});
   const registry=new ModelRegistry(runtime);
   const provider=config.providers.find(provider=>provider.id==='openai');
   for(let i=0;i<2;i++){
    const requestAuth=await resolveImageAuth(provider,dir,registry,{});
    assert.equal(requestAuth.apiKey,access);
    assert.equal(requestAuth.baseUrl,'https://chatgpt.com/backend-api/codex');
    assert.doesNotMatch(JSON.stringify(requestAuth),/fixture-.*refresh/);
   }
   assert.equal(refreshes,1);
   assert.equal(JSON.parse(await readFile(authPath,'utf8'))[id].refresh,'fixture-rotated-refresh');
   await runtime.logout(id);
   await assert.rejects(resolveImageAuth(provider,dir,registry,{}),/No credential/);
   assert.equal(refreshes,1);
  } finally {globalThis.fetch=blockedFetch;}
 });
 // Exercise the actual enabled catalog; do not force model flags to make tests pass.
 const enabledModels=config.models.filter(model=>model.enabled!==false);
 const bytes=Buffer.from([137,80,78,71,13,10,26,10]);
 const generatedEntries=[];
 const token=`header.${Buffer.from(JSON.stringify({'https://api.openai.com/auth':{chatgpt_account_id:'test-account'}})).toString('base64url')}.signature`;
 for(const selected of enabledModels){
  const provider=config.providers.find(p=>p.id===selected.provider);
  const baseUrl=provider.adapter==='openai-codex-images'?'https://chatgpt.com/backend-api/codex':'https://token-plan.cn-beijing.maas.aliyuncs.com/api/v1';
  const runtime=createRuntimeImagesModels(config,provider,baseUrl);
  const imageModel=runtime.getModelOfType('image',provider.id,selected.id);
  assert.equal(imageModel.id,selected.id);
  assert.equal(imageModel.type,'image');
  assert.equal(imageModel.api,provider.adapter);
  assert.equal(imageModel.baseUrl,baseUrl);
  assert.deepEqual(runtime.getModels(provider.id),[]); // Chat-facing reads must not expose image models.
  assert.equal(runtime.getModel(provider.id,selected.id),undefined);
  assert.deepEqual(runtime.getModelsOfType('image',provider.id).map(model=>model.id),
   enabledModels.filter(model=>model.provider===provider.id).map(model=>model.id));
  for(const edit of [false,true]){
   const images=edit?[{type:'image',mimeType:'image/png',data:bytes.toString('base64')}]:[];
   const command=resolveImageCommand({prompt:'test',help:false},selected,images.length,config);
   const calls=[];
   const mockFetch=async(url,options)=>{
    calls.push(String(url));assert.equal(options.redirect,'error');
    if(options.method==='POST'){
     assert.equal(JSON.parse(options.body).model,selected.id);
     assert.equal(JSON.parse(options.body).complexity,selected.complexity?.default);
     if(provider.adapter==='openai-codex-images')return Response.json({data:[{b64_json:bytes.toString('base64')}]});
     return Response.json({output:{choices:[{message:{content:[{image:'https://cdn.example.test/result.png'}]}}]}});
    }
    assert.equal(options.headers,undefined);
    return new Response(bytes,{headers:{'content-type':'image/png'}});
   };
   const result=await generateAndSave(config,command,images,dir,async()=>({apiKey:token,baseUrl}),new AbortController().signal,mockFetch);
   assert.equal(result.entries.length,1);assert.deepEqual(await readFile(result.entries[0].path),bytes);
   generatedEntries.push(...result.entries);
   assert.equal(calls.length,provider.adapter==='openai-codex-images'?1:2);
  }
 }
 // Generic disabled behavior uses a synthetic fixture, never a real model's availability.
 const disabledConfig=structuredClone(config);
 const openaiProvider=disabledConfig.providers.find(p=>p.id==='openai');
 const disabled={...structuredClone(disabledConfig.models.find(m=>m.provider===openaiProvider.id)),key:'disabled-test-model',id:'disabled-test-id',name:'Disabled test model',enabled:false};
 disabledConfig.models.push(disabled);
 const defaultRuntime=createRuntimeImagesModels(disabledConfig,openaiProvider,'https://chatgpt.com/backend-api/codex');
 assert.equal(defaultRuntime.getModelOfType('image',disabled.provider,disabled.id),undefined);
 assert.ok(!defaultRuntime.getAllModels().some(model=>model.id===disabled.id));
 const disabledCommand={prompt:'synthetic',help:false,modelKey:disabled.key,provider:disabled.provider,model:disabled.id,modelConfig:disabled,providerConfig:openaiProvider,size:'auto'};
 await assert.rejects(generateAndSave(disabledConfig,disabledCommand,[],dir,async()=>assert.fail('Disabled model resolved auth'),new AbortController().signal,async()=>assert.fail('Disabled model fetched')),/disabled/);
 // Success timings are logged without changing transport; failures survive SDK flattening.
 assert.ok((await readdir(path.join(dir,'.pi','image-generation-logs'))).some(name=>name.startsWith('success-')));
 for(const provider of config.providers){
  const selected=config.models.find(model=>model.provider===provider.id);
  const command=resolveImageCommand({prompt:'PRIVATE_DIAGNOSTIC_PROMPT',help:false},selected,0,config);
  const baseUrl=provider.adapter==='openai-codex-images'?'https://chatgpt.com/backend-api/codex':'https://token-plan.cn-beijing.maas.aliyuncs.com/api/v1';
  let calls=0;
  await assert.rejects(generateAndSave(config,command,[],dir,async()=>({apiKey:token,baseUrl}),new AbortController().signal,async()=>{
   calls++;throw new TypeError('fetch failed',{cause:Object.assign(new Error('connect timed out'),{code:'UND_ERR_CONNECT_TIMEOUT'})});
  }),(error)=>{
   assert.match(error.message,/UND_ERR_CONNECT_TIMEOUT/);
   assert.match(error.message,/诊断日志（当前项目）：/);
   assert.doesNotMatch(error.message,/PRIVATE_DIAGNOSTIC_PROMPT|signature/);
   assert.ok(error.message.length<800);
   return true;
  });
  assert.equal(calls,1);
 }
 const diagnosticFiles=(await readdir(path.join(dir,'.pi','image-generation-logs'))).filter(name=>name.startsWith('error-'));
 assert.equal(diagnosticFiles.length,config.providers.length);
 for(const filename of diagnosticFiles){
  const text=await readFile(path.join(dir,'.pi','image-generation-logs',filename),'utf8');
  assert.match(text,/UND_ERR_CONNECT_TIMEOUT/);assert.doesNotMatch(text,/PRIVATE_DIAGNOSTIC_PROMPT|signature/);
 }
 const {default:extension,publishOutcome,registerImageCommands}=await jiti.import('../extensions/index.ts');
 let handler;const notices=[];const entries=[];const renderers=new Map();
 const pi={registerEntryRenderer(type,renderer){renderers.set(type,renderer);},registerCommand(_name,command){handler=command.handler;},on(){},appendEntry(type,data){entries.push({type,data});}};
 await extension(pi);
 const ctx={mode:'rpc',isIdle:()=>true,ui:{notify:(text)=>notices.push(text)}};
 await handler('--help',ctx);assert.match(notices.at(-1),/model-key/);
 await handler('--settings',ctx);assert.match(notices.at(-1),/TUI/);
 // Real 2.5/2.6 models appear with positioning and advance to the parameter menu.
 // Cancel there so no credentials or paid request are needed for this UI check.
 const registry={
  getProvider:id=>id==='openai-codex'?{baseUrl:'https://chatgpt.com/backend-api/codex'}:undefined,
  getProviderAuthStatus:()=>({configured:true}),
  getProviderAuth:async()=>assert.fail('Cancelled command resolved credentials'),
 };
 for(const key of ['openai-sunburst','openai-flare','openai-sunburst-26','openai-flare-26']){
  const questions=[];
  await handler('synthetic',{...ctx,mode:'tui',cwd:dir,modelRegistry:registry,ui:{...ctx.ui,
   editor:async()=> 'synthetic',
   select:async(title,options)=>{
    questions.push({title,options});
    if(title==='图片任务')return options[0];
    if(title==='图片模型')return itemOptions(enabledModels.filter(m=>m.provider==='openai'),config.providers.find(p=>p.id==='openai').defaultModel).find(o=>o.item.key===key).label;
    return undefined;
   },
   custom:async()=>assert.fail('Cancelled before generation'),
  }});
  const modelQuestion=questions.find(q=>q.title==='图片模型');
  assert.ok(modelQuestion);
  for(const model of enabledModels.filter(m=>m.provider==='openai')){
   assert.ok(modelQuestion.options.some(option=>option.startsWith(`${model.name} - ${model.description}`)));
  }
  assert.ok(questions.some(q=>q.title===`${config.models.find(m=>m.key===key).name} - 参数`),`${key} must be selectable`);
 }
 // Keep the controller's diagnostic rendering tested separately from the cross-process fixture.
 await registerImageCommands(pi,{submit:(_agent,cwd,command,images,authorize,_id,signal)=>generateAndSave(config,command,images,cwd,authorize,signal,globalThis.fetch)});
 const failureCwd=path.join(dir,'rpc-failure');let failedCalls=0;
 globalThis.fetch=async()=>{failedCalls++;throw new TypeError('fetch failed',{cause:Object.assign(new Error('DNS lookup failed'),{code:'ENOTFOUND',syscall:'getaddrinfo'})});};
 await handler('openai PRIVATE_RPC_PROMPT',{...ctx,cwd:failureCwd,modelRegistry:{
  getProvider:id=>id==='openai-codex'?{baseUrl:'https://chatgpt.com/backend-api/codex'}:undefined,
  getProviderAuthStatus:()=>({configured:true}),
  getProviderAuth:async()=>({auth:{apiKey:token}}),
 }});
 assert.equal(failedCalls,1);
 const failureNotice=notices.at(-1);
 assert.match(failureNotice,/ENOTFOUND/);assert.match(failureNotice,/DNS/);
 assert.doesNotMatch(failureNotice,/PRIVATE_RPC_PROMPT|signature|\x1b/);
 assert.ok(failureNotice.length<800);
 const logReference=failureNotice.match(/诊断日志（当前项目）：([^\n]+)$/)[1];
 const failureLog=JSON.parse(await readFile(path.join(failureCwd,logReference),'utf8'));
 assert.equal(failureLog.causes[1].code,'ENOTFOUND');
 assert.equal(failureLog.model,'gpt-image-2');
 assert.equal((await readdir(path.join(failureCwd,'.pi','image-generation-logs'))).length,1);
 globalThis.fetch=async()=>{throw new Error('Unexpected network request');};
 // Instantiate a fresh extension like /reload; it must register a fresh handler.
 const previous=handler;await extension(pi);assert.notEqual(handler,previous);
 // Publish a batch without opening an app, invoking an agent turn or writing HTML.
 const outputDir=path.join(dir,'.pi','generated-images');
 const legacyGalleryPath=path.join(outputDir,'gallery-historical.html');
 const legacyHtml='<!doctype html><title>Historical gallery</title>';
 await writeFile(legacyGalleryPath,legacyHtml);
 const outputFilesBefore=(await readdir(outputDir)).sort();
 await publishOutcome(pi,{...ctx,cwd:dir},{entries:generatedEntries,texts:[]});
 const expectedImageCount=enabledModels.length*2;
 assert.equal(generatedEntries.length,expectedImageCount);
 assert.equal(entries.length,expectedImageCount);
 assert.deepEqual(entries.map(entry=>entry.data),generatedEntries);
 assert.ok(entries.every(entry=>!('galleryPath' in entry.data)));
 const imageUrl=pathToFileURL(entries[0].data.path).href;
 for(const entry of generatedEntries){
  const url=pathToFileURL(entry.path).href;
  assert.equal(notices.at(-1).split(url).length-1,1);
 }
 assert.ok(notices.at(-1).includes(`Saved ${expectedImageCount} image`));
 assert.doesNotMatch(notices.at(-1),/\x1b|Browser preview|\.html/); // RPC stays plain text.
 assert.deepEqual((await readdir(outputDir)).sort(),outputFilesBefore);
 // Reloaded history is text-only; the explicit preview validates just the selected file.
 await extension(pi);
 const theme={fg:(color,text)=>color==='mdLink'?`\x1b[94m${text}\x1b[39m`:text,underline:(text)=>`\x1b[4m${text}\x1b[24m`};
 const renderer=renderers.get('pi-image-generation');
 const {createPreviewView}=await jiti.import('../src/result-view.ts');
 for(const data of [entries[0].data,{...entries[0].data,galleryPath:legacyGalleryPath}]){
  const rendered=renderer({data:JSON.parse(JSON.stringify(data))},{},theme).render(1000).join('\n');
  assert.match(rendered,/\/image --preview/);
  assert.ok(rendered.includes(data.path));
  assert.doesNotMatch(rendered,/file:\/\/|\x1b\]8;|\.html/);
 }
 let previewClosed=false;
 const previewNotices=notices.length;
 await handler('--preview',{...ctx,mode:'tui',sessionManager:{getBranch:()=>entries.map(entry=>({type:'custom',customType:entry.type,data:entry.data}))},ui:{...ctx.ui,
  select:async(_title,options)=>options.find(option=>option.endsWith(generatedEntries[0].path)),
  custom:async factory=>{
   const view=factory({},theme,{},()=>{previewClosed=true;});
   assert.ok(view.render(1000).join('\n').includes(imageUrl));
   view.handleInput('\r');
  },
 }});
 assert.equal(notices.length,previewNotices);
 assert.equal(previewClosed,true);
 // Publication no longer needs a writable cwd and cannot fail while creating a preview file.
 const noticeCount=notices.length;
 await publishOutcome(pi,{...ctx,cwd:generatedEntries[0].path},{entries:[generatedEntries[0]],texts:[]});
 assert.equal(entries.length,expectedImageCount+1);
 assert.equal(notices.length,noticeCount+1);
 assert.match(notices.at(-1),/Saved 1 image/);
 assert.ok(notices.at(-1).includes(imageUrl));
 assert.deepEqual(await readFile(generatedEntries[0].path),bytes);
 // Missing/corrupt histories retain plain paths, not opening links.
 const corruptPath=path.join(outputDir,'corrupt.png');
 await writeFile(corruptPath,'not an image');
 for(const filePath of [path.join(outputDir,'missing.png'),corruptPath]){
  const rendered=createPreviewView({...generatedEntries[0],path:filePath},theme).render(1000).join('\n');
  assert.match(rendered,/图片预览不可用/);
  assert.ok(rendered.includes(filePath));
  assert.ok(!rendered.includes(pathToFileURL(filePath).href));assert.doesNotMatch(rendered,/\x1b\]8;/);
 }
 await rm(corruptPath);
 for(const filePath of [undefined,'.pi/generated-images/relative.png',path.join(dir,'outside.png')]){
  const rendered=renderer({data:{...generatedEntries[0],path:filePath}},{},theme).render(1000).join('\n');
  assert.match(rendered,/保存路径无效/);
  assert.ok(!rendered.includes('file:///'));
 }
 // Real OSC 8 targets and styling, not merely a string containing a file URL.
 const {formatImageLink}=await jiti.import('../src/preview-link.ts');
 const {getCapabilities,setCapabilities,Text,visibleWidth,stripTerminalSequences,getOsc8LinkAtColumn}=await jiti.import('@earendil-works/pi-tui');
 const originalCapabilities=getCapabilities();
 try {
  setCapabilities({images:null,trueColor:true,hyperlinks:true});
  const specialPath=path.join(dir,'.pi','generated-images','原图 space # % "\x1b.png');
  const specialUrl=pathToFileURL(specialPath).href;
  assert.equal(fileURLToPath(specialUrl),specialPath);
  assert.match(specialUrl,/%20/);assert.match(specialUrl,/%23/);assert.match(specialUrl,/%25/);
  assert.match(specialUrl,/%1B/i);
  const formatted=formatImageLink(specialPath,theme);
  assert.ok(formatted.startsWith(`\x1b]8;;${specialUrl}\x1b\\`));
  assert.ok(formatted.includes('\x1b[94m'));assert.ok(formatted.includes('\x1b[4m'));
  assert.equal(stripTerminalSequences(formatted),specialUrl);
  assert.equal(getOsc8LinkAtColumn(formatted,0),specialUrl);
  assert.equal(getOsc8LinkAtColumn(formatted+' AFTER',specialUrl.length),undefined);
  assert.equal(formatImageLink(specialPath),specialUrl);
  for(const width of [24,60]){
   const lines=new Text(formatted,0,0).render(width);
   assert.ok(lines.length>1);
   assert.equal(lines.map(line=>stripTerminalSequences(line).trimEnd()).join(''),specialUrl);
   for(const line of lines){
    const length=stripTerminalSequences(line).trimEnd().length;
    assert.ok(visibleWidth(line)<=width);
    for(let col=0;col<length;col++)assert.equal(getOsc8LinkAtColumn(line,col),specialUrl);
    assert.equal(getOsc8LinkAtColumn(line+' AFTER',width),undefined);
   }
  }
  const component=createPreviewView(entries[0].data,theme);
  const linkLine=component.render(1000).find(line=>stripTerminalSequences(line).startsWith('file:///'));
  assert.equal(getOsc8LinkAtColumn(linkLine,0),imageUrl);
  assert.ok(linkLine.includes('\x1b[94m'));
  // A theme refresh must recompute styles rather than reuse pre-styled cached text.
  const changedTheme={...theme};
  const themedComponent=createPreviewView(entries[0].data,changedTheme);
  themedComponent.render(1000);
  changedTheme.fg=(color,text)=>color==='mdLink'?`\x1b[96m${text}\x1b[39m`:text;
  themedComponent.invalidate();
  assert.ok(themedComponent.render(1000).join('\n').includes('\x1b[96m'));
  // The explicit preview displays one original link, including when hyperlinks are unsupported.
  // Neither the normal history entries nor the completion notification expose one.
  for(const hyperlinks of [true,false]){
   setCapabilities({images:null,trueColor:true,hyperlinks});
   for(const batch of [[generatedEntries[0]],generatedEntries]){
    const start=entries.length;const noticeStart=notices.length;
    await publishOutcome(pi,{...ctx,mode:'tui',cwd:dir,ui:{...ctx.ui,theme}},{entries:batch,texts:[]});
    const published=entries.slice(start);
    assert.equal(published.length,batch.length);
    assert.equal(notices.length,noticeStart+1);
    assert.equal(notices.at(-1),`已保存 ${batch.length} 张图片`);
    for(const entry of batch)assert.ok(!notices.at(-1).includes(entry.path));
    assert.ok(published.every(entry=>!('galleryPath' in entry.data)));
    const history=published.flatMap(entry=>renderer({data:entry.data},{},theme).render(1000));
    assert.doesNotMatch(history.join('\n')+notices.at(-1),/file:\/\/|\x1b\]8;/);
    const rendered=published.flatMap(entry=>createPreviewView(entry.data,theme).render(1000));
    const visible=rendered.map(stripTerminalSequences).join('\n');
    assert.equal(visible.split('打开原图').length-1,batch.length);
    assert.doesNotMatch(visible,/Browser preview|\.html/);
    for(const entry of batch){
     const tuiUrl=pathToFileURL(entry.path).href;
     assert.equal(visible.split(tuiUrl).length-1,1);
     const previewLine=rendered.find(line=>stripTerminalSequences(line).startsWith(tuiUrl));
     assert.equal(getOsc8LinkAtColumn(previewLine,0),hyperlinks?tuiUrl:undefined);
     assert.ok(previewLine.includes('\x1b[94m'));
    }
    assert.ok(!JSON.stringify(published).includes('\\u001b'));
   }
  }
  setCapabilities({images:null,trueColor:true,hyperlinks:false});
  const fallback=formatImageLink(specialPath,theme);
  assert.ok(!fallback.includes('\x1b]8;'));assert.equal(stripTerminalSequences(fallback),specialUrl);
  component.invalidate();
  const fallbackLine=component.render(1000).find(line=>stripTerminalSequences(line).startsWith('file:///'));
  assert.equal(getOsc8LinkAtColumn(fallbackLine,0),undefined);
  assert.equal(stripTerminalSequences(fallbackLine).trimEnd(),imageUrl);
 } finally {setCapabilities(originalCapabilities);}
 assert.deepEqual((await readdir(outputDir)).sort(),outputFilesBefore);
 assert.equal(await readFile(legacyGalleryPath,'utf8'),legacyHtml);
 for(const entry of generatedEntries)assert.deepEqual(await readFile(entry.path),bytes);
 const {runTuiHostChecks}=await import('./tui-host.mjs');
 await runTuiHostChecks({jiti,sdk,dir,config,token,bytes,t});
 console.log('Host-backed offline checks executed (see test runner summary): mocked generation/edit, safe transport diagnostics/logs through SDK and RPC, direct original links without HTML writes, historical entries/reload, preview failure, styled OSC 8 targets, wrapping, theme refresh, per-image TUI link deduplication and RPC/unsupported-terminal fallback.');
}finally{globalThis.fetch=originalFetch;await rm(dir,{recursive:true,force:true});}
});
