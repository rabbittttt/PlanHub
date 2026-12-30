import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';import path from 'node:path';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {developmentLogRoot,loadPersistentDataRoot,loadAppIntegrations} from '../scripts/app-integrations.mjs';
import {containerSpec} from '../scripts/container-runtime.mjs';
test('one development data root reaches every managed service',async()=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'central-root-'));
 try{
  assert.equal(developmentLogRoot(root,await loadPersistentDataRoot(root,{env:{}})),path.resolve(root,'../工作台数据/logs'));
  await mkdir(path.join(root,'integration'));
  await writeFile(path.join(root,'integration/apps.json'),JSON.stringify({dataRoot:'../state',applications:{orderiq:{type:'proxy',target:'http://127.0.0.1:9999',stripPrefix:true,rootRoutes:[],healthPath:'/health',healthKeys:['ok'],start:{cwd:'.',command:'python.exe',args:[]}}}}));
  assert.equal(developmentLogRoot(root,await loadPersistentDataRoot(root,{env:{}})),path.resolve(root,'../state/logs'));
  const apps=await loadAppIntegrations(root,{env:{}});
  assert.equal(apps.orderiq.start.env.PLANHUB_DATA_ROOT,path.resolve(root,'../state'));
  assert.equal(apps.orderiq.start.env.ORDER_SOURCE_MODE,'auto');
  assert.equal(apps.orderiq.start.env.ORDER_PREPROCESS_DB,path.resolve(root,'../state/database/order-preprocess/order-preprocess.sqlite3'));
  assert.equal(await loadPersistentDataRoot(root,{env:{PLANHUB_DATA_ROOT:'../override'}}),path.resolve(root,'../override'));
 }finally{await rm(root,{recursive:true,force:true});}
});
test('new native and container stores are central; legacy runtime remains explicit',()=>{
 const binding={arguments:['{data}','{shared}'],sharedDataDirectory:'车型配置'};
 const config={sharedDirectory:'shared',databaseDirectory:'database',publicOrigin:'http://localhost'};
 assert.equal(containerSpec('vehicle-config',binding,config).data,'/runtime/database/vehicle-config');
 assert.equal(containerSpec('vehicle-config',binding,{...config,databaseDirectory:undefined}).data,'/runtime/shared/车型配置');
 for(const id of ['orderiq','forecast','sop','vehicle-config','quicklook']){
  const settings={...config,quicklookSourceBase:'shared',databaseDirectory:'private/db'};
  const spec=containerSpec(id,binding,settings);
  if(id==='vehicle-config')assert.equal(spec.env.SHARED_DATA_ROOT,spec.shared);
  assert.equal(spec.env.ORDER_SOURCE_MODE,process.env.ORDER_SOURCE_MODE?.trim()||'auto');
  assert.equal(spec.env.ORDER_PREPROCESS_DB,'/runtime/private/db/order-preprocess/order-preprocess.sqlite3');
  const native=containerSpec(id,binding,settings,{pathApi:path.win32,runtime:'X:\\runtime'});
  assert.equal(native.env.ORDER_PREPROCESS_DB,'X:\\runtime\\private\\db\\order-preprocess\\order-preprocess.sqlite3');
 }
 assert.throws(()=>containerSpec('sop',{}, {...config,databaseDirectory:'../escape'}));
});
