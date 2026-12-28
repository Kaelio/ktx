import net from 'node:net';import {Transform} from 'node:stream';
const R=+process.env.BPS;const thr=()=>new Transform({transform(b,_,cb){setTimeout(()=>cb(null,b),b.length/R*1000)}});
import http from 'node:http';
const up=process.env.UPSTREAM?new URL(process.env.UPSTREAM):null;const D=+process.env.DELAY_MS;
const s=http.createServer((q,r)=>{r.writeHead(501);r.end()});
s.on('connect',(q,c,h)=>{console.log(q.url);const [host,port]=q.url.split(':');const go=()=>{let u;if(up){u=net.connect(+up.port,up.hostname,()=>{const a=up.username?'Proxy-Authorization: Basic '+Buffer.from(decodeURIComponent(up.username)+':'+decodeURIComponent(up.password)).toString('base64')+'\r\n':'';u.write(`CONNECT ${q.url} HTTP/1.1\r\nHost: ${q.url}\r\n${a}\r\n`);(R&&/pythonhosted/.test(host)?u.pipe(thr()).pipe(c):u.pipe(c));c.pipe(u)})}else{u=net.connect(+port,host,()=>{c.write('HTTP/1.1 200 OK\r\n\r\n');(R&&/pythonhosted/.test(host)?u.pipe(thr()).pipe(c):u.pipe(c));c.pipe(u)})}u.on('error',()=>c.destroy());c.on('error',()=>u.destroy())};
if(/pypi|pythonhosted/.test(host)){console.log('delay',host);setTimeout(go,D)}else go()});
s.listen(8877,'127.0.0.1');
