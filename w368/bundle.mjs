import { readdirSync } from 'node:fs'; import { pathToFileURL } from 'node:url'; import { resolve } from 'node:path';
const s=resolve('../../node_modules/.pnpm'); const d=readdirSync(s).filter(x=>x.startsWith('rolldown@')).sort().at(-1);
const { build } = await import(pathToFileURL(resolve(s,d,'node_modules/rolldown/dist/index.mjs')).href);
await build({ input:'src/__b.ts', external:(id)=>!/^(\.|\/|src\/|\0|[A-Za-z]:)/.test(id), platform:'node', logLevel:'silent', output:{ file:'dist-m/b.mjs', format:'esm', codeSplitting:false } });
