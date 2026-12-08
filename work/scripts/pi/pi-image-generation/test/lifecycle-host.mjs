import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { readdir } from 'node:fs/promises';
import path from 'node:path';

export async function runLifecycleHostChecks({t,jiti,dir}) {
 const {generateAndSave}=await jiti.import('../src/runtime.ts');
 const {resolveImageCommand}=await jiti.import('../src/command.ts');
 const {readTestConfig,getModel}=await jiti.import('./config-helpers.ts');
 const config=await readTestConfig();
 const command=resolveImageCommand({prompt:'offline',help:false},getModel(config,'openai-flare-26'),0,config);
 const files=async()=>(await readdir(path.join(dir,'.pi','generated-images'))).sort();

 await t.test('pre-aborted runtime does not resolve credentials, send or save',async()=>{
  const controller=new AbortController();
  controller.abort();
  const before=await files();
  await assert.rejects(generateAndSave(config,command,[],dir,async()=>assert.fail('Pre-abort resolved auth'),controller.signal,
   async()=>assert.fail('Pre-abort sent HTTP')),error=>error.name==='AbortError');
  assert.deepEqual(await files(),before);
 });

 for(const settlement of ['resolve','reject','never']) await t.test(`cancelled authorization cannot dispatch even if it later ${settlement}s`, {timeout:5000}, async()=>{
  const controller=new AbortController();
  const entered=Promise.withResolvers();
  const gate=Promise.withResolvers();
  let calls=0;
  const pending=generateAndSave(config,command,[],dir,()=>{entered.resolve();return gate.promise},controller.signal,
   async()=>{calls++;throw new Error('Cancelled authorization reached transport')});
  const cancelled=assert.rejects(pending,error=>error.name==='AbortError');
  await entered.promise;
  assert.equal(getEventListeners(controller.signal,'abort').length,1);
  controller.abort();
  await cancelled;
  if(settlement==='resolve')gate.resolve({apiKey:'fixture',baseUrl:'https://chatgpt.com/backend-api/codex'});
  if(settlement==='reject')gate.reject(new Error('late authorization failure'));
  await new Promise(setImmediate);
  assert.equal(calls,0);
  assert.equal(getEventListeners(controller.signal,'abort').length,0);
 });
}
