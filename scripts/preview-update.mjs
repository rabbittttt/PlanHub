// The worker owns the child handles and the live proxy. A batch is only
// committed after every selected child is healthy. No old and new writer overlap.
import {setTimeout as delay} from 'node:timers/promises';

export function previewUpdates({prepare,replace,check,commit,stopping,drainMs=120000,settleMs=3000}){
  const paused=new Set(),active=new Map(),offline=new Set();
  function acceptRequest(id,response){
    if(paused.has(id)||offline.has(id))return false;
    active.set(id,(active.get(id)??0)+1);
    response.once('close',()=>active.set(id,active.get(id)-1));
    return true;
  }
  async function update(request,report){
    if(stopping())throw new Error('门户正在停止，无法更新。');
    const {current,next}=await prepare(request);
    const ids=next.manifest.applications;
    const touched=[];
    report('预检通过，等待以下应用的请求完成：'+ids.join(', '));
    for(const id of ids)paused.add(id);
    const start=Date.now();
    try{
      while(ids.some(id=>active.get(id))){
        if(Date.now()-start>=drainMs)throw new Error('仍有请求未完成，未停止应用，请稍后再试。');
        await delay(100);
      }
      for(const id of ids){
        if(stopping())throw new Error('门户正在停止。');
        report('正在切换 '+id+' 到 '+next.versions[id]);
        touched.push(id);
        await replace(id,next.releases[id]);
      }
      await delay(settleMs);
      for(const id of ids)await check(id);
      if(stopping())throw new Error('门户正在停止。');
      await commit(next,Number(((Date.now()-start)/1000).toFixed(1)));
      for(const id of ids)offline.delete(id);
    }catch(error){
      if(!touched.length||stopping())throw error;
      report('更新失败，正在恢复本批原版本：'+error.message);
      const failed=[];
      for(const id of touched.reverse()){
        try{
          await replace(id,current.releases[id]);
          await check(id);
          offline.delete(id);
        }catch(recovery){
          // Never proxy credentials to a port after a failed recovery.
          offline.add(id);
          failed.push(id+'（'+recovery.message+'）');
        }
      }
      const result=failed.length?'以下应用恢复失败，已暂停对应入口：'+failed.join(', '):'已恢复本批原版本。';
      throw new Error(error.message+'。'+result);
    }finally{
      for(const id of ids)paused.delete(id);
    }
  }
  return {acceptRequest,update,paused,offline};
}
