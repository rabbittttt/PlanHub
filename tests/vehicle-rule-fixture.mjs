import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {resolveSopPython} from '../scripts/sop-python.mjs';

export function writeVehicleRules(filename) {
  const root=fileURLToPath(new URL('../',import.meta.url));
  const python=resolveSopPython({root,sourceRoot:fileURLToPath(new URL('../../SOP维护/',import.meta.url))});
  const script="import sqlite3,sys,json; db=sqlite3.connect(sys.argv[1]); db.execute('CREATE TABLE state(id INTEGER PRIMARY KEY,data TEXT)'); db.execute('INSERT INTO state VALUES (2,?)',(json.dumps(dict(merge_groups=[])),)); db.commit(); db.close()";
  const result=spawnSync(python,['-B','-c',script,filename],{encoding:'utf8',windowsHide:true});
  if(result.status!==0)throw new Error(result.error?.message||result.stderr);
}
