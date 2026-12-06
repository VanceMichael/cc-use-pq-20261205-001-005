import type {Release} from '../model.js';
import type {Ledger} from '../ledger.js';
import {requireThat} from '../input.js';

export function releasesFor(store:Ledger, order:string, garment:number): Release[] {
  return store.list('releases',order).filter(r=>r.garment===garment);
}

export function latestRelease(store:Ledger, order:string, garment:number): Release|null {
  const rows=releasesFor(store,order,garment);
  if (!rows.length) return null;
  return rows.reduce((a,b)=>a.at>b.at||(a.at===b.at&&a.id>b.id)?a:b);
}

export function custodyOf(store:Ledger, order:string, garment:number): 'store'|'customer' {
  const release=latestRelease(store,order,garment);
  if (!release) return 'store';
  const back=store.list('returns',order).some(r=>r.release===release.id);
  return back?'store':'customer';
}

export function requireInStore(store:Ledger, order:string, garment:number) {
  requireThat(custodyOf(store,order,garment)==='store','garment-away',
    '衣件已由顾客取走，须确认实物送回门店后才能办理');
}
