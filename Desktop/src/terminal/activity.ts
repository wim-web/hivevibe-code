import { readFileSync } from 'node:fs';
import koffi from 'koffi';

const darwinChildList = (() => {
  if (process.platform !== 'darwin') return;
  try {
    const lib = koffi.load('/usr/lib/libproc.dylib');
    return lib.func('int proc_listchildpids(int, void*, int)');
  } catch {
    return undefined;
  }
})();

export function shellHasChildren(pid: number): boolean {
  if (darwinChildList) return darwinChildList(pid, Buffer.alloc(4), 4) > 0;
  if (process.platform !== 'linux') return false;
  try {
    return readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8').trim().length > 0;
  } catch {
    return false;
  }
}
