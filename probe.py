import json,re,collections,urllib.request,urllib.parse,time
from concurrent.futures import ThreadPoolExecutor
U="https://services9.arcgis.com/Gh9awoU677aKree0/arcgis/rest/services/Florida_Statewide_Cadastral/FeatureServer/0/query"
C="alachua baker bay bradford brevard broward calhoun charlotte citrus clay collier columbia miamidade desoto dixie duval escambia flagler franklin gadsden gilchrist glades gulf hamilton hardee hendry hernando highlands hillsborough holmes indianriver jackson jefferson lafayette lake lee leon levy liberty madison manatee marion martin monroe nassau okaloosa okeechobee orange osceola palmbeach pasco pinellas polk putnam stjohns stlucie santarosa sarasota seminole sumter suwannee taylor union volusia wakulla walton washington".split()
NO={c:11+i for i,c in enumerate(C)}
def q(**k):
    k={"f":"json","returnGeometry":"false",**k}
    for i in range(3):
        try:
            r=json.load(urllib.request.urlopen(urllib.request.Request(U,urllib.parse.urlencode(k).encode()),timeout=40))
            if "error" in r: raise Exception(str(r["error"])[:200])
            return r["features"]
        except Exception as e: err=e; time.sleep(1)
    return err
D=json.load(open("feed.json"))["records"]; by=collections.defaultdict(list)
for r in D: by[r["county"]].append(r["parcel_id"])
def variants(p):
    s=re.sub(r"[^A-Za-z0-9]","",p); v=[p,s,p.replace("-"," "),p.replace("-",""),p.replace(" ",""),p.replace(".","")]
    return list(dict.fromkeys(v))
def one(c):
    ids=by[c]; out=[]; n=NO[c]
    f=q(where=f"CO_NO={n} AND PARCEL_ID IS NOT NULL",outFields="PARCEL_ID,PARCELNO,ALT_KEY,PHY_CITY",resultRecordCount=3,resultOffset=5000)
    out.append(f"== {c} {n} feed {ids[:2]} state "+(json.dumps([list(x['attributes'].values()) for x in f]) if isinstance(f,list) else str(f)))
    hit=collections.Counter(); miss=[]; tot=0; m={}
    sample=ids[:60]
    vs={v:i for i in sample for v in variants(i)}
    inn=",".join("'"+v.replace("'","''")+"'" for v in vs)
    for col in ("PARCEL_ID","PARCELNO","ALT_KEY"):
        f=q(where=f"CO_NO={n} AND {col} IN ({inn})",outFields=col)
        if not isinstance(f,list): out.append("  ERR "+str(f)); continue
        got=set(vs[x['attributes'][col]] for x in f if x['attributes'][col] in vs); hit[col]=len(got); m[col]=got
    got=set().union(*m.values()) if m else set()
    out.append(f"  {len(got)}/{len(set(sample))} {dict(hit)} missed {[i for i in sample if i not in got][:3]}")
    return "\n".join(out)
with ThreadPoolExecutor(6) as ex:
    for t in ex.map(one,sorted(by)): print(t,flush=True)
