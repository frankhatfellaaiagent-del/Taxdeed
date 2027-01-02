import json,re,collections,urllib.request,urllib.parse,time
from concurrent.futures import ThreadPoolExecutor
U="https://services9.arcgis.com/Gh9awoU677aKree0/arcgis/rest/services/Florida_Statewide_Cadastral/FeatureServer/0/query"
C="alachua baker bay bradford brevard broward calhoun charlotte citrus clay collier columbia miamidade desoto dixie duval escambia flagler franklin gadsden gilchrist glades gulf hamilton hardee hendry hernando highlands hillsborough holmes indianriver jackson jefferson lafayette lake lee leon levy liberty madison manatee marion martin monroe nassau okaloosa okeechobee orange osceola palmbeach pasco pinellas polk putnam stjohns stlucie santarosa sarasota seminole sumter suwannee taylor union volusia wakulla walton washington".split()
NO={c:11+i for i,c in enumerate(C)}
def q(**k):
    k={"f":"json","returnGeometry":"false",**k}
    for i in range(2):
        try:
            r=json.load(urllib.request.urlopen(urllib.request.Request(U,urllib.parse.urlencode(k).encode()),timeout=20))
            if "error" in r: raise Exception(str(r["error"])[:200])
            return r["features"]
        except Exception as e: err=e; time.sleep(1)
    return err
D=json.load(open("feed.json"))["records"]; by=collections.defaultdict(list)
for r in D: by[r["county"]].append(r["parcel_id"])

def cutup(s,*n):
    o=[];i=0
    for k in n: o.append(s[i:i+k]); i+=k
    return o+([s[i:]] if s[i:] else [])
def variants(p,c):
    s=re.sub(r"[^A-Za-z0-9]","",p); v=[p,s,p.replace("-"," "),p.replace(" ","")]
    if c=="duval": v.append(s+"R")
    if c=="clay" and len(s)==20: v.append("-".join(cutup(s,2,2,2,6,3,2)))
    if c=="flagler" and len(s)==19: v.append("-".join(cutup(s,2,2,2,4,5,4)))
    return [x for x in dict.fromkeys(v) if x]
def one(c):
    ids=sorted(set(by[c])); n=NO[c]; out=[]; t=time.time()
    f=q(where=f"CO_NO={n} AND PARCEL_ID IS NOT NULL",outFields="PARCEL_ID,PARCELNO,ALT_KEY,PHY_CITY",resultRecordCount=3)
    out.append(f"== {c} {n} feed {ids[:2]} state "+(json.dumps([list(x['attributes'].values()) for x in f]) if isinstance(f,list) else str(f)))
    got=set(); dup=collections.Counter()
    for i in range(0,len(ids),60):
        vs={v:x for x in ids[i:i+60] for v in variants(x,c)}
        inn=",".join("'"+v.replace("'","''")+"'" for v in vs)
        f=q(where=f"CO_NO={n} AND PARCEL_ID IN ({inn})",outFields="PARCEL_ID")
        if not isinstance(f,list): out.append("  ERR "+str(f)); continue
        for x in f:
            k=vs.get(x['attributes']['PARCEL_ID'])
            if k: got.add(k); dup[k]+=1
    out.append(f"  {len(got)}/{len(ids)} several shapes {sum(1 for v in dup.values() if v>1)} missed {[i for i in ids if i not in got][:4]} {time.time()-t:.1f}s")
    return "\n".join(out)
with ThreadPoolExecutor(8) as ex:
    for t in ex.map(one,sorted(by)): print(t,flush=True)
for w in ("CO_NO=22 AND PARCEL_ID LIKE '%01676001'","CO_NO=15 AND ALT_KEY='2001173'","CO_NO=19 AND ALT_KEY='1040531'"):
    t=time.time(); f=q(where=w,outFields="PARCEL_ID,ALT_KEY"); print("== slow?",w,str(f)[:200],f"{time.time()-t:.1f}s",flush=True)
t=time.time(); i=json.load(urllib.request.urlopen("https://www.arcgis.com/sharing/rest/content/items/efa909d6b1c841d298b0a649e7f71cf2?f=json",timeout=20)); print("== item",i.get("title"),"|",re.sub("<[^>]+>"," ",i.get("licenseInfo") or "")[:1200],"|",i.get("accessInformation"),"|",re.sub("<[^>]+>"," ",i.get("description") or "")[:900])
