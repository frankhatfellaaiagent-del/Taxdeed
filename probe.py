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
    if c=="clay" and len(s)==17: v.append("-".join(cutup(s,2,2,2,6,3,2)))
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

P={r["parcel_id"]:r for r in D}
def show(name,**k):
    t=time.time(); f=q(**k); print("==",name,(json.dumps([x["attributes"] for x in f][:5])+f" n={len(f)}") if isinstance(f,list) else str(f),f"{time.time()-t:.1f}s",flush=True)
def near(r,d=0.006): return dict(geometry=f"{r['lng']-d},{r['lat']-d},{r['lng']+d},{r['lat']+d}",geometryType="esriGeometryEnvelope",inSR=4326,spatialRel="esriSpatialRelIntersects")
O="CO_NO,PARCEL_ID,ALT_KEY,PHY_ADDR1"
for x in ("014426","014426","024426"): show("lee prefix "+x,where=f"PARCEL_ID LIKE '{x}%' AND CO_NO=46",outFields=O,resultRecordCount=4)
for x in ("01-44-26-06-00061.0060","02-44-26-02-00017.0010"):
    for pat in (x[:9]+"%", "0144260600061%"): show("lee "+x+" "+pat,where=f"PARCEL_ID LIKE '{pat}'",outFields=O,resultRecordCount=4)
for c in ("lee","hillsborough","brevard","hernando"):
    for r in [r for r in D if r["county"]==c and r["lat"]][:2]:
        num=r["property_address"].split()[0]
        show(f"{c} near {r['parcel_id']} {r['property_address']}",where=f"PHY_ADDR1 LIKE '{num} %'",outFields=O,**near(r))
        show(f"{c} near altkey",where=f"ALT_KEY='{r['parcel_id']}'",outFields=O,**near(r))
print("== timing one at a time")
import random
random.seed(4); S=[r for r in D if r["county"] in ("polk","duval","palmbeach","orange","marion","escambia","charlotte","volusia")]
for r in random.sample(S,8):
    inn=",".join("'"+v+"'" for v in variants(r["parcel_id"],r["county"]))
    show("id only "+r["county"],where=f"PARCEL_ID IN ({inn})",outFields="CO_NO,PARCEL_ID",returnGeometry="true",outSR=4326,geometryPrecision=6)
    show("id+county",where=f"CO_NO={NO[r['county']]} AND PARCEL_ID IN ({inn})",outFields="CO_NO,PARCEL_ID",returnGeometry="true",outSR=4326,geometryPrecision=6)
