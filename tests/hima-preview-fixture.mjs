// Disposable loopback-only gateway and application for test_app_navigation.py.
import http from 'node:http';
import path from 'node:path';
import {cp,writeFile} from 'node:fs/promises';
import {createContainerPortal} from '../scripts/container-runtime.mjs';
import {LOCAL_PREVIEW_ORIGIN,startLocalPreviewPortal} from '../scripts/local-preview-gateway.mjs';

const [, ,root,parentOrigin]=process.argv;
const payload=path.join(root,'portal');
await cp(new URL('../portal',import.meta.url),payload,{recursive:true,errorOnExist:true,force:false});
const app={id:'vehicle-config',name:'车型配置',url:'/vehicle-config/',enabled:true,status:'ready'};
await writeFile(path.join(payload,'config/apps.json'),JSON.stringify({
  platform:{name:'智选车计划部工作台'},groups:[{id:'tools',name:'工具',apps:[app]}]
}));
const child=http.createServer((req,res)=>{
  if(req.method==='POST'&&req.url==='/save'){
    req.resume();
    res.writeHead(200,{'Content-Type':'application/json'});
    return res.end(JSON.stringify({actor:req.headers['x-config-user'],admin:req.headers['x-config-admin']}));
  }
  res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});
  res.end('<!doctype html><script>addEventListener("message",e=>document.documentElement.dataset.employee=e.data.account)</script>');
});
await new Promise(resolve=>child.listen(0,'127.0.0.1',resolve));
const config={schemaVersion:1,publicOrigin:LOCAL_PREVIEW_ORIGIN,port:4173,listenAddress:'127.0.0.1',
  proxySecret:'a'.repeat(64),sopSecret:'b'.repeat(64),vehicleSecret:'c'.repeat(64),
  accountParentOrigin:parentOrigin,himaPostMessage:true,windowsPreviewDomain:'TEST',
  preview:{mode:'direct',schemaVersion:1,user:'TEST\\launcher',sourceDirectory:root,createdAt:new Date().toISOString()},
  accessAdmins:['owner'],appAccess:[{accounts:['owner'],apps:[app.id]}]};
const clock = Date.now;
let elapsed = 0;
Date.now = () => clock() + elapsed;
const portal=createContainerPortal(payload,{planhub:{port:4173},[app.id]:{port:child.address().port}},config,{root});
Date.now = clock;
const gateway=await startLocalPreviewPortal(portal,config,{port:0,host:'127.0.0.1',authenticate:()=>401});
config.previewGatewayOrigin='http://127.0.0.1:'+gateway.address().port;
console.log(config.previewGatewayOrigin);
process.stdin.on('data', () => {
  // Advance the gateway's clock past the initial ticket lifetime.
  elapsed += 9 * 3600000;
  console.log('awake');
});
process.stdin.resume();
process.stdin.on('end',()=>{
  gateway.close();
  gateway.closeAllConnections();
  child.close();
  child.closeAllConnections();
});
