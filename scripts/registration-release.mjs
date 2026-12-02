import path from 'node:path';
import {lstat} from 'node:fs/promises';
import {readRelease} from './release-validation.mjs';
import {containerSpec} from './container-runtime.mjs';

const plain=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const strings=value=>Array.isArray(value)&&value.length>0&&value.every(item=>typeof item==='string');
export function availablePort(ports,id){
  if(ports.applications[id])return ports.applications[id];
  const used=new Set([ports.portal,...Object.values(ports.applications)]);
  for(let port=8781;port<=65535;port++)if(!used.has(port))return port;
  throw new Error('没有可分配的发布端口');
}
export async function publicationProfile(root,input,integration,portable,previous={}){
  if(input.type==='static')return {kind:'static',binding:{type:'static',stripPrefix:true,healthPath:'/'}};
  const release=input.release;
  if(!plain(release))throw new Error('缺少发布配置');
  if(!strings(release.arguments))throw new Error('请提供包内 Python 启动参数');
  const source=release.keep?previous:release;
  let profile;
  if(source.releasePath){
    const releasePath=portable(root,source.releasePath);
    const {manifest,payload}=await readRelease(path.resolve(root,releasePath),input.id);
    if(manifest.type!=='service'||manifest.healthPath!==integration.healthPath)throw new Error('发布包类型或健康路径与应用不一致');
    if(!(await lstat(path.join(payload,'requirements.txt'))).isFile())throw new Error('包内缺少 requirements.txt');
    for(const arg of release.arguments.filter(value=>value.startsWith('{payload}/')&&value.endsWith('.py'))){
      if(!manifest.files.some(file=>file.path===arg.slice('{payload}/'.length)))throw new Error('包内启动脚本不存在：'+arg);
    }
    profile={kind:'release',releasePath};
  }else{
    const build=source.build;
    if(!plain(build)||!strings(build.args)||!build.args.some(a=>a.includes('{output}')))throw new Error('构建参数须为字符串数组，并把 {output} 传给原项目构建脚本');
    const sourceRoot=portable(root,build.cwd||source.sourceRoot||integration.start?.cwd);
    const command=portable(root,build.command||integration.start?.command);
    if(!(await lstat(path.resolve(root,sourceRoot))).isDirectory()||!(await lstat(path.resolve(root,command))).isFile())throw new Error('构建目录或命令不存在');
    const script=build.args.find(a=>a.endsWith('.py'));
    if(script&&!(await lstat(path.resolve(root,sourceRoot,script))).isFile())throw new Error('构建脚本不存在：'+script);
    profile={...(release.keep?previous:{}),kind:release.keep?previous.kind:'release',sourceRoot,build:{command,args:build.args}};
  }
  const environment=release.environment??{};
  if(!plain(environment)||!Object.values(environment).every(v=>typeof v==='string'))throw new Error('发布环境变量须为 JSON 字符串对象');
  if(![...release.arguments,...Object.values(environment)].some(value=>value.includes('{port}')))throw new Error('包内服务须使用 {port} 监听分配的端口');
  const binding={...(previous.binding?.type==='service'?previous.binding:{}),type:'service',arguments:release.arguments,environment,stripPrefix:integration.stripPrefix,healthPath:integration.healthPath};
  delete binding.healthText;delete binding.healthKeys;delete binding.healthExpected;
  if(integration.healthText)binding.healthText=integration.healthText;
  else {binding.healthKeys=integration.healthKeys;if(integration.healthExpected)binding.healthExpected=integration.healthExpected;}
  containerSpec(input.id,{...binding,port:input.port},{publicOrigin:'http://localhost',sharedDirectory:'shared',databaseDirectory:'database',quicklookSourceBase:'shared'});
  return {...profile,binding};
}
export async function askPublication(ask,input,previous,binding){
  if(input.type==='static')return {};
  const release={};
  const keep=previous?.kind!=='static'&&(previous?.build||previous?.releasePath);
  const mode=await ask('发布来源：1 原项目构建，2 已生成的标准包目录'+(keep?'，3 沿用已有构建配置':''),keep?'3':'1');
  if(mode==='3'&&keep)release.keep=true;
  else if(mode==='2')release.releasePath=await ask('标准包目录（含 app-release.json 和 payload）',previous?.releasePath);
  else if(mode==='1'){
    release.build={cwd:await ask('构建工作目录',previous?.sourceRoot||input.start?.cwd),
      command:await ask('构建解释器或程序（相对门户）',previous?.build?.command||input.start?.command||'../.venv/Scripts/python.exe'),
      args:JSON.parse(await ask('构建参数 JSON 数组',JSON.stringify(previous?.build?.args||['-B','scripts/build_release.py','--version','{version}','--destination','{output}'])))};
  }else throw new Error('发布来源无效');
  const args=(input.start?.args||[]).map(a=>a.endsWith('.py')&&!path.isAbsolute(a)?'{payload}/'+a:a);
  release.arguments=JSON.parse(await ask('B 上包内 Python 启动参数 JSON 数组',JSON.stringify(binding?.arguments||args)));
  release.environment=JSON.parse(await ask('B 上环境变量 JSON；共享输入用 {shared}，持久目录用 {data}',JSON.stringify(binding?.environment||{})));
  return release;
}
