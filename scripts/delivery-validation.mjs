import path from 'node:path';
import crypto from 'node:crypto';
import {readFile,readdir,lstat} from 'node:fs/promises';
import {digestFile,readRelease,validatePythonEntry} from './release-validation.mjs';

export const DELIVERY_SCHEMA=2;
export const DELIVERY_PLATFORM='windows/amd64+linux/amd64';
// Retain checksum compatibility with deliveries containing the retired previewPort field.
// New launchers use only port; an old per-preview preference never controls startup.
export const runtimeContract=bindings=>Object.fromEntries(Object.entries(bindings).map(([id,{previewPort,...binding}])=>[id,binding]));
const canonical=value=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])])):value;
// Snapshot data does not depend on the transport ports assigned to services.
export const snapshotContractHash=bindings=>crypto.createHash('sha256').update(JSON.stringify(canonical(Object.fromEntries(Object.entries(runtimeContract(bindings)).map(([id,{port,...binding}])=>[id,binding]))))).digest('hex');
export const readJson=async file=>JSON.parse((await readFile(file,'utf8')).replace(/^\uFEFF/,''));
export async function hashFile(file){return (await digestFile(file)).sha256;}
export function safeName(name){return typeof name==='string'&&name.length>0&&!/[\\:*?"<>|\x00-\x1f]/.test(name)&&!name.startsWith('/')&&name.split('/').every(p=>p&&!p.startsWith('.')&&!/[. ]$/.test(p));}
export async function noLinks(file){
  for(let current=path.resolve(file);;current=path.dirname(current)){
    try{if((await lstat(current)).isSymbolicLink())throw new Error('Linked delivery paths are not allowed: '+current);}catch(error){if(error.code!=='ENOENT')throw error;}
    if(path.dirname(current)===current)break;
  }
}
const sklearnLibraries='runtime/python/Lib/site-packages/sklearn/.libs';
export function safeDeliveryPath(name,directory=false){
  if(typeof name!=='string')return false;
  if(safeName(name))return true;
  if(name==='.dockerignore')return !directory;
  if(name===sklearnLibraries)return directory;
  if(directory||!name.startsWith(sklearnLibraries+'/'))return false;
  const file=name.slice(sklearnLibraries.length+1);
  return !file.includes('/')&&safeName(file)&&/\.dll$/i.test(file)&&!/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])\./i.test(file);
}
export async function deliveryFiles(root){
  await noLinks(root);
  const result=[];
  async function visit(directory){
    for(const entry of await readdir(directory,{withFileTypes:true})){
      const filename=path.join(directory,entry.name),name=path.relative(root,filename).split(path.sep).join('/');
      await noLinks(filename);
      if(!safeDeliveryPath(name,entry.isDirectory()))throw new Error('Invalid delivery path: '+name);
      if(entry.isDirectory())await visit(filename);
      else if(entry.isFile())result.push(name);
      else throw new Error('Delivery contains a non-file: '+name);
    }
  }
  await visit(root);return result.sort();
}
export async function enabledApplicationIds(registryPath){
  const registry=await readJson(registryPath);
  const ids=['planhub',...registry.groups.flatMap(group=>group.apps).filter(app=>app.enabled).map(app=>app.id)];
  if(new Set(ids).size!==ids.length||ids.some(id=>!/^[a-z][a-z0-9-]{0,39}$/.test(id)||id==='network'))throw new Error('Invalid or duplicate enabled portal application');
  return ids;
}
export async function validateReleases(releases,{complete=false}={}){
  if(!Object.keys(releases).length)throw new Error('No releases supplied');
  if(complete){
    if(!releases.planhub)throw new Error('Complete delivery requires planhub');
    const expected=await enabledApplicationIds(path.join(releases.planhub.payload,'config/apps.json'));
    if(expected.sort().join('|')!==Object.keys(releases).sort().join('|'))throw new Error('Incomplete delivery: releases must exactly match enabled portal applications');
  }
}
export function validateBindings(bindings,releases){
  const ports=new Set();
  for(const [id,binding] of Object.entries(bindings)){
    if(!/^[a-z][a-z0-9-]{0,39}$/.test(id)||!Number.isInteger(binding.port)||binding.port<1024||binding.port>65535||ports.has(binding.port))throw new Error('Invalid or duplicate runtime port: '+id);
    ports.add(binding.port);
    if(Object.hasOwn(binding,'sharedDataDirectory')&&!safeName(binding.sharedDataDirectory))throw new Error('Invalid shared data directory: '+id);
  }
  for(const [id,release] of Object.entries(releases)){
    if(!bindings[id]||bindings[id].type!==release.manifest.type)throw new Error('Configure the runtime binding for '+id);
    if(release.manifest.type==='service')validatePythonEntry(bindings[id].arguments,release.manifest);
    const health=id==='sop'?'/sop'+release.manifest.healthPath.replace(/^\/sop/,''):release.manifest.healthPath;
    if(bindings[id].healthPath!==health)throw new Error('Health path differs from runtime binding: '+id);
  }
}
export async function validateDelivery(packageRoot,{requireComplete=false}={}){
  const root=path.resolve(packageRoot);await noLinks(root);
  const manifest=await readJson(path.join(root,'delivery.json'));
  if(manifest.schemaVersion!==DELIVERY_SCHEMA||manifest.platform!==DELIVERY_PLATFORM||typeof manifest.complete!=='boolean'||(requireComplete&&!manifest.complete))throw new Error('Use a complete current delivery folder (selection 0 or 1) for local preview.');
  const runtimeMode=manifest.runtimeMode??'included';
  if(manifest.selective!==undefined){
    if(manifest.selective!==true||manifest.complete||runtimeMode!=='reuse')throw new Error('Invalid selective delivery mode.');
  }else if(!['included',manifest.complete?'reuse':'none'].includes(runtimeMode))throw new Error('Invalid Windows runtime mode.');
  if(!Array.isArray(manifest.applications)||!manifest.applications.length||new Set(manifest.applications).size!==manifest.applications.length||manifest.applications.some(id=>!/^[a-z][a-z0-9-]{0,39}$/.test(id)||id==='network'))throw new Error('Invalid delivery application set');
  if(!manifest.files||typeof manifest.files!=='object'||Array.isArray(manifest.files))throw new Error('Invalid delivery checksums');
  // Check the delivery and application manifests against the same stream.
  // Never reuse digests across the source, copy or final verification stages.
  const names=new Set(),deferred=new Set();
  for(const [name,hash] of Object.entries(manifest.files)){
    if(!safeDeliveryPath(name)||name==='delivery.json'||names.has(name.toLowerCase())||!/^[a-f0-9]{64}$/.test(hash))throw new Error('Invalid delivery checksum entry');
    names.add(name.toLowerCase());await noLinks(path.join(root,name));
    const payload=/^releases\/([^/]+)\/payload\//.exec(name);
    if(payload&&manifest.applications.includes(payload[1]))deferred.add(name);
    else if(await hashFile(path.join(root,name))!==hash)throw new Error('Delivery file is damaged: '+name);
  }
  const actual=(await deliveryFiles(root)).filter(name=>name!=='delivery.json');
  if(actual.length!==names.size||actual.some(name=>!Object.hasOwn(manifest.files,name)))throw new Error('Delivery file set differs from its manifest');
  const releases={};
  for(const id of manifest.applications){
    const checkPayload=(relative,hash)=>{
      const name='releases/'+id+'/payload/'+relative;
      if(!deferred.delete(name)||manifest.files[name]!==hash)throw new Error('Delivery file is damaged: '+name);
    };
    releases[id]=await readRelease(path.join(root,'releases',id),id,{checkPayload});
    if(manifest.versions?.[id]!==releases[id].manifest.version)throw new Error('Delivery version differs: '+id);
  }
  if(deferred.size)throw new Error('Unverified delivery payload: '+deferred.values().next().value);
  await validateReleases(releases,{complete:manifest.complete});
  const bindings=await readJson(path.join(root,'bindings.json'));validateBindings(bindings,releases);
  if(manifest.selective){
    if(!bindings.planhub||Object.keys(manifest.versions).length!==manifest.applications.length)throw new Error('Invalid selective application set.');
    if(releases.planhub){
      const enabled=await enabledApplicationIds(path.join(releases.planhub.payload,'config/apps.json'));
      if(enabled.sort().join('|')!==Object.keys(bindings).sort().join('|'))throw new Error('Portal registry differs from the selective delivery bindings.');
    }
  }
  if(crypto.createHash('sha256').update(JSON.stringify(runtimeContract(bindings))).digest('hex')!==manifest.contractHash)throw new Error('Runtime bindings differ from delivery');
  if(manifest.snapshotContractHash!==undefined&&manifest.snapshotContractHash!==snapshotContractHash(bindings))throw new Error('Snapshot bindings differ from delivery');
  for(const file of [...(runtimeMode==='none'?[]:['launcher/native-preview.mjs']),'deploy.ps1','compose.json','build-docker.ps1',...(runtimeMode==='included'?['runtime/node/node.exe']:[])])if(!Object.hasOwn(manifest.files,file))throw new Error('Required launcher file is missing: '+file);
  if(runtimeMode==='included'&&Object.values(releases).some(release=>release.manifest.type==='service')&&!Object.hasOwn(manifest.files,'runtime/python/python.exe'))throw new Error('Bundled Python is missing');
  if(runtimeMode!=='included'&&Object.keys(manifest.files).some(name=>name.startsWith('runtime/')))throw new Error('Program-only delivery must not include a Windows runtime.');
  return {root,manifest,bindings,releases};
}
