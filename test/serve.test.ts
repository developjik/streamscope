import http from 'node:http';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { spawn, execFileSync } from 'node:child_process';
import { expect,test } from 'vitest';
import { startServe } from '../src/serve.js';
import { startRecordingProxy } from '../src/proxy.js';
import { startReplayServer } from '../src/replay.js';
import { readTrace } from '../src/trace.js';

async function fixture(){const root=await fs.mkdtemp(path.join(os.tmpdir(),'streamscope-serve-'));const upstream=http.createServer((req,res)=>{res.writeHead(200,{'content-type':'text/event-stream'});res.end(`data: ${JSON.stringify({choices:[{delta:{content:req.url}}]})}\n\ndata: [DONE]\n\n`);});upstream.listen(0,'127.0.0.1');await once(upstream,'listening');const addr=upstream.address();if(!addr||typeof addr==='string')throw new Error('port');return{root,target:`http://127.0.0.1:${addr.port}`,done:async()=>{upstream.closeAllConnections();await new Promise<void>(r=>upstream.close(()=>r()));await fs.rm(root,{recursive:true,force:true});}};}
const dirs=async(root:string)=>(await fs.readdir(root)).filter(n=>!n.startsWith('.'));
async function sessions(root:string){for(let i=0;i<100;i++){const names=await dirs(root);if(names.length)return names;await new Promise(r=>setTimeout(r,10));}throw new Error('no session');}
/** Poll until a condition holds; a fixed sleep races the recorder's async finalize. */
async function waitFor<T>(what:string,read:()=>Promise<T>,ready:(value:T)=>boolean,timeoutMs=5000):Promise<T>{let last:T|undefined;const deadline=Date.now()+timeoutMs;for(;;){last=await read();if(ready(last))return last;if(Date.now()>deadline)throw new Error(`timed out after ${timeoutMs}ms waiting for ${what}: ${JSON.stringify(last).slice(0,200)}`);await new Promise(r=>setTimeout(r,10));}}
test('serve records, lists, switches and replays two sessions without restarting',async()=>{
 const f=await fixture();const h=await startServe({target:f.target,outDir:f.root,port:0,panelPort:0,speed:0});
 try{
  expect(await (await fetch(h.url)).text()).toContain('No sessions yet');
  expect((await fetch(new URL('/',h.url))).status).toBe(404);
  // The proxy's response can finish before the recorder has rewritten events.jsonl
  // and cleared .recording, so a session is only servable once it settles. Waiting on
  // the panel itself (not on a sleep or on the directory count) makes this deterministic.
  const panel=async(id:string)=>waitFor(`panel for ${id}`,async()=>{const r=await fetch(h.url+'sessions/'+encodeURIComponent(id));return{status:r.status,body:await r.text()};},v=>v.status===200&&v.body.includes('← Sessions'));
  await (await fetch(h.proxyUrl+'/first')).text();const first=(await sessions(f.root))[0]!;
  await panel(first);
  await (await fetch(h.proxyUrl+'/second')).text();
  const ids=await waitFor('two recorded sessions',()=>dirs(f.root),names=>names.length>=2);expect(ids).toHaveLength(2);
  const list=await (await fetch(h.url)).text();for(const id of ids)expect(list).toContain(encodeURIComponent(id));
  for(const id of ids){const {body:panelHtml}=await panel(id);expect(panelHtml).toContain('← Sessions');const trace=await readTrace(path.join(f.root,id));expect(await(await fetch(h.url+'sessions/'+encodeURIComponent(id)+'/stream')).text()).toBe(trace.frames.map(x=>x.raw).join(''));expect(((await(await fetch(h.url+'sessions/'+encodeURIComponent(id)+'/trace.json')).json()) as {frames:unknown[]}).frames).toHaveLength(trace.frames.length);}
  expect(first).toBeTruthy();
  await expect(startServe({target:f.target,outDir:f.root,port:0,panelPort:0})).rejects.toThrow(/already in use/);
  await fs.mkdir(path.join(f.root,'bad'));await fs.writeFile(path.join(f.root,'bad','events.jsonl'),'not json');
  expect((await fetch(h.url+'sessions/bad/stream')).status).toBe(400);
  await fs.symlink(path.dirname(f.root),path.join(f.root,'escape'));
  expect((await fetch(h.url+'sessions/escape/stream')).status).toBe(400);
  expect((await fetch(h.url+'sessions/%2e%2e%2foutside/stream')).status).toBe(400);
  expect((await fetch(h.url,{method:'POST'})).status).toBe(405);
 }finally{await h.close();await h.close();await f.done();}
});
test('port conflicts reject clearly and release both proxy and root lock',async()=>{
 const f=await fixture();const blocker=http.createServer();blocker.listen(0,'127.0.0.1');await once(blocker,'listening');const addr=blocker.address();if(!addr||typeof addr==='string')throw new Error('port');
 try{
  for(const create of [()=>startServe({target:f.target,outDir:f.root,port:addr.port,panelPort:0}),()=>startServe({target:f.target,outDir:f.root,port:0,panelPort:addr.port}),()=>startRecordingProxy({target:f.target,port:addr.port}),()=>startReplayServer({trace:{meta:{v:1,kind:'meta',session:'x',adapter:'sse',framing:'sse',protocol:'generic',startedAt:new Date().toISOString()},frames:[]},port:addr.port})])await expect(create()).rejects.toThrow(/cannot listen/);
  const h=await startServe({target:f.target,outDir:f.root,port:0,panelPort:0});await h.close();expect(await fs.readdir(f.root)).toEqual([]);
 }finally{await new Promise<void>(r=>blocker.close(()=>r()));await f.done();}
});
test('built serve CLI exits cleanly on SIGTERM and releases listeners and lock',async()=>{
 execFileSync(process.platform==='win32'?'npm.cmd':'npm',['run','build'],{cwd:process.cwd(),stdio:'pipe'});
 const f=await fixture();const child=spawn(process.execPath,['dist/cli.js','serve','--target',f.target,'--port','0','--panel-port','0','--out',f.root,'--quiet'],{cwd:process.cwd(),stdio:['ignore','pipe','pipe']});
 let output='';child.stdout.on('data',d=>output+=d.toString());let error='';child.stderr.on('data',d=>error+=d.toString());
 try{
  for(let i=0;i<200&&!output.includes('panel:');i++){if(child.exitCode!==null)throw new Error(error);await new Promise(r=>setTimeout(r,10));}
  expect(output).toContain('panel:');const urls=output.match(/http:\/\/127\.0\.0\.1:\d+/g)!;await(await fetch(urls[0]!+'/cli')).text();
  child.kill('SIGTERM');expect((await once(child,'exit'))[0]).toBe(0);await expect(fetch(urls.at(-1)!)).rejects.toThrow();expect((await fs.readdir(f.root)).includes('.streamscope-serve.lock')).toBe(false);
 }finally{if(child.exitCode===null){child.kill('SIGKILL');await once(child,'exit');}await f.done();}
});


test('active POST recording is unavailable and stopping cancels its upstream connection',async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'serve-post-'));let ended:()=>void=()=>{};const closed=new Promise<void>(r=>ended=r);
 const upstream=http.createServer((req,res)=>{req.resume();res.writeHead(200,{'content-type':'text/event-stream'});res.write('data: waiting\n\n');res.on('close',ended);});upstream.listen(0,'127.0.0.1');await once(upstream,'listening');const addr=upstream.address();if(!addr||typeof addr==='string')throw Error('port');
 const h=await startServe({target:`http://127.0.0.1:${addr.port}`,outDir:root,port:0,panelPort:0});
 try{const response=await fetch(h.proxyUrl+'/hang',{method:'POST',body:'hello'});const id=(await sessions(root))[0]!;
 expect((await fetch(h.url+'sessions/'+encodeURIComponent(id))).status).toBe(400);expect(await(await fetch(h.url)).text()).toContain('still recording');
 await h.close();await Promise.race([closed,new Promise((_,reject)=>setTimeout(()=>reject(Error('upstream leaked')),1000))]);await response.body?.cancel().catch(()=>{});
 }finally{await h.close();upstream.closeAllConnections();await new Promise<void>(r=>upstream.close(()=>r()));await fs.rm(root,{recursive:true,force:true});}
});
test('recording marker prevents partial legacy session replay',async()=>{const f=await fixture();const h=await startServe({target:f.target,outDir:f.root,port:0,panelPort:0});try{await fs.mkdir(path.join(f.root,'partial'));await fs.writeFile(path.join(f.root,'partial','.recording'),'active');await fs.writeFile(path.join(f.root,'partial','events.jsonl'),JSON.stringify({v:1,kind:'meta',session:'partial',adapter:'sse',framing:'sse',protocol:'generic',startedAt:new Date(0).toISOString()})+'\n');expect((await fetch(h.url+'sessions/partial/stream')).status).toBe(400);await fs.unlink(path.join(f.root,'partial','.recording'));expect((await fetch(h.url+'sessions/partial/stream')).status).toBe(200);}finally{await h.close();await f.done();}});


test('SIGTERM during startup releases an acquired root lock',async()=>{
 const f=await fixture();const logFile=path.join(f.root,'started');
 const code=`import {run} from ${JSON.stringify(new URL('../bin/cli.ts',import.meta.url).pathname)};`;
 void code;void logFile;
 const child=spawn(process.execPath,['dist/cli.js','serve','--target',f.target,'--port','0','--panel-port','0','--out',f.root,'--quiet'],{stdio:['ignore','pipe','pipe']});
 try{for(let i=0;i<1000;i++){if(await fs.stat(path.join(f.root,'.streamscope-serve.lock')).then(()=>true,()=>false))break;if(child.exitCode!==null)throw Error('early exit');await new Promise(r=>setTimeout(r,1));}child.kill('SIGTERM');expect((await once(child,'exit'))[0]).toBe(0);expect(await fs.stat(path.join(f.root,'.streamscope-serve.lock')).then(()=>true,()=>false)).toBe(false);}finally{if(child.exitCode===null){child.kill('SIGKILL');await once(child,'exit');}await f.done();}
});
