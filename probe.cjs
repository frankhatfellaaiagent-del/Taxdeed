const fs=require('fs'),vm=require('vm');const html=fs.readFileSync('dashboard/index.html','utf8');const cut=(a,b)=>{const i=html.indexOf(a);return html.slice(i,html.indexOf(b,i))};
const c=vm.createContext({console,URLSearchParams,Promise,setTimeout,localStorage:{getItem:()=>null},fetch:(u,o)=>fetch(u,{...o,signal:AbortSignal.timeout(30000)})});
vm.runInContext('const S={};'+cut('function parcelLatLng(','const inBounds')+cut('function wktToLatLngs(','function runLandCheck('),c);
const D=JSON.parse(fs.readFileSync('feed.json')).records;const seen=new Set(),all=D.filter(r=>{const k=r.county+r.parcel_id;if(seen.has(k))return false;seen.add(k);return true});
let x=7;const rnd=()=>(x=(x*16807)%2147483647)/2147483647;const pick=all.map(r=>[rnd(),r]).sort((a,b)=>a[0]-b[0]).slice(0,500).map(a=>a[1]);
(async()=>{const t0=Date.now(),res=[],q=[...pick];const name=k=>({stjohns:'St. Johns',stlucie:'St. Lucie',miamidade:'Miami-Dade'}[k]||k);
await Promise.all(Array.from({length:12},async()=>{for(let r;(r=q.shift())&&Date.now()-t0<150000;){const p={id:r.county+r.parcel_id,county:name(r.county),parcel:r.parcel_id,lat:r.lat,lng:r.lng};const t=Date.now();let ok=false,err='';try{ok=await vm.runInContext('(p)=>lotFind(p)',c)(p)}catch(e){err=e.message}
const ms=Date.now()-t;let road='';if(ok){p.geometry=ok;c.P=p;try{const g=vm.runInContext('lcGeom(P)',c);road=vm.runInContext('(r,g)=>lcAccess(r,g)',c)(await vm.runInContext('(g)=>lcRoadsNear(g)',c)(g),g).status}catch(e){road='err '+e.message}}
res.push({c:r.county,id:r.parcel_id,ok:!!ok,err,ms,road,had:r.lat!=null})}}));
const n=f=>res.filter(f).length,ms=res.map(r=>r.ms).sort((a,b)=>a-b);
console.log('== tried',res.length,'of',all.length,'matched',n(r=>r.ok),'lookup failed',n(r=>r.err),'| no address before:',n(r=>!r.had),'now placed',n(r=>!r.had&&r.ok),'| ms median',ms[ms.length>>1],'p90',ms[Math.floor(ms.length*.9)]);
const g={};for(const r of res)if(!r.ok)(g[r.c]=g[r.c]||[]).push(r.id+(r.err?'!':''));console.log('== unmatched',JSON.stringify(Object.fromEntries(Object.entries(g).map(([k,v])=>[k,v.length+' '+v.slice(0,3)]))));
const a={};for(const r of res)if(r.ok)a[r.road]=(a[r.road]||0)+1;console.log('== road',JSON.stringify(a));console.log('== landlocked',JSON.stringify(res.filter(r=>r.road==='landlocked').slice(0,12).map(r=>r.c+' '+r.id)));console.log('== errors',JSON.stringify([...new Set(res.map(r=>r.err).filter(Boolean))].slice(0,5)));process.exit(0)})();
