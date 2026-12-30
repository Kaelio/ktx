import { spawnSync } from 'node:child_process';
import { ensureManagedLocalEmbeddingsDaemon } from './managed-local-embeddings.js';
const mode=()=>{const r=spawnSync('powershell',['-NoProfile','-File','..\\..\\w368\\mode.ps1'],{stdio:['inherit','pipe','pipe'],encoding:'utf8'});return (r.stdout+r.stderr).trim();};
const wait=(ms:number)=>new Promise(r=>setTimeout(r,ms));
console.log('MODE before start: '+mode());
await ensureManagedLocalEmbeddingsDaemon({cliVersion:'0',projectDir:'.',installPolicy:'auto',io:{stdout:process.stdout,stderr:process.stderr} as any,
 ensureRuntime:async()=>({layout:{},manifest:{}} as any),startDaemon:async()=>{await wait(1500);return {status:'started',baseUrl:'http://127.0.0.1:1',layout:{},state:{}} as any}} as any);
console.log('MODE after start: '+mode()); console.log('INGEST RUNNING'); await wait(8000); console.log('INGEST FINISHED, Ctrl-C had no effect'); process.exit(0);
