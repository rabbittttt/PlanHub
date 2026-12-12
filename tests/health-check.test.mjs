import test from 'node:test';
import http from 'node:http';
import {checkService} from '../scripts/container-runtime.mjs';
import assert from 'node:assert/strict';
import {probeServiceHealth} from '../scripts/health-check.mjs';
const jsonProbe={target:'http://127.0.0.1:8765',healthPath:'/api/catalog',healthKeys:['tables','status']};
const pageProbe={...jsonProbe,healthPath:'/',healthKeys:[],healthText:'<title>数据速查</title>',healthTimeoutMs:5000};

test('lightweight page identity succeeds while a scanning catalog exceeds its deadline',async()=>{
 const fetcher=async(url,{signal})=>{
  if(new URL(url).pathname==='/')return new Response('<title>数据速查</title>');
  return new Promise((resolve,reject)=>{const active=setTimeout(()=>resolve(new Response('{}')),3000);signal.addEventListener('abort',()=>{clearTimeout(active);reject(signal.reason);},{once:true});});
 };
 const slow=await probeServiceHealth({...jsonProbe,healthTimeoutMs:1000},{fetcher});assert.equal(slow.reason,'TIMEOUT');
 assert.deepEqual(await probeServiceHealth(pageProbe,{fetcher}),{ok:true,status:200});
});

test('the health probe bounds bytes read without relying on content-length',async()=>{
 const fetcher=async()=>new Response('测试数据');
 const result=await probeServiceHealth(pageProbe,{fetcher,maxBytes:8});
 assert.equal(result.reason,'RESPONSE_TOO_LARGE');
});

test('wrong HTML identity, HTTP failure and legacy JSON probes remain distinguishable',async()=>{
 assert.equal((await probeServiceHealth(pageProbe,{fetcher:async()=>new Response('<title>Other service</title>')})).reason,'SERVICE_IDENTITY_MISMATCH');
 assert.equal((await probeServiceHealth(pageProbe,{fetcher:async()=>new Response('not-ready',{status:503})})).status,503);
 assert.deepEqual(await probeServiceHealth(jsonProbe,{fetcher:async()=>new Response(JSON.stringify({tables:[],status:{}}))}),{ok:true,status:200});
 assert.equal((await probeServiceHealth(jsonProbe,{fetcher:async()=>new Response('{}')})).reason,'MISSING_HEALTH_KEYS');
 assert.equal((await probeServiceHealth(jsonProbe,{fetcher:async()=>new Response('<html>wrong format</html>')})).reason,'NOT_JSON');
});

test('development and release health checks agree on status, identity, BOM, byte limits and deadlines',async t=>{
  let status=200,body='ok',slow=false;
  const service=http.createServer((req,res)=>{
    res.writeHead(status);
    if(!slow){res.end(body);return;}
    res.write('o');
    const interval=setInterval(()=>res.write(' '),30);
    res.on('close',()=>clearInterval(interval));
  });
  await new Promise(resolve=>service.listen(0,'127.0.0.1',resolve));
  t.after(()=>{service.close();service.closeAllConnections();});
  const port=service.address().port;
  const config={publicOrigin:'http://localhost',sharedDirectory:'shared'};
  const plain={healthText:'ok'},json={healthKeys:['ok','app'],healthExpected:{ok:true,app:'sample'}};
  async function check(fields,expected){
    const binding={type:'service',port,healthPath:'/healthz',healthTimeoutMs:slow?150:3000,...fields};
    const dev=await probeServiceHealth({...binding,target:'http://127.0.0.1:'+port});
    assert.equal(dev.ok,expected,JSON.stringify(dev));
    if(expected) await checkService('sample',binding,config);
    else await assert.rejects(checkService('sample',binding,config),slow?/TIMEOUT/:/sample:/);
  }
  for(const [text,ok] of [['ok',true],[' \tok\r\n',true],['broken',false],['not ok',false],['ok!',false]]){
    body=text;await check(plain,ok);
  }
  body='ok';status=201;await check(plain,false);status=200;
  body='<p>ready</p>';await check({healthText:'ready',healthTextMode:'contains'},true);
  body='\uFEFF{"ok":true,"app":"sample"}';await check(json,true);
  body='{"ok":true}';await check(json,false);
  body='{"ok":true,"app":"other"}';await check(json,false);
  body='字'.repeat(22000)+'ok';await check({...plain,healthTextMode:'contains'},false);
  slow=true;await check(plain,false);
});

test('cancelled health probes release a pending operation during shutdown',async()=>{
  const abort=new AbortController();
  const result=probeServiceHealth({...jsonProbe,healthSignal:abort.signal},{
    fetcher:(_, {signal})=>new Promise((resolve,reject)=>{
      signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
    })
  });
  abort.abort();
  assert.equal((await result).ok,false);
});
