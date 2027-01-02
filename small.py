import json,sys,time,urllib.request,urllib.parse
sys.path.insert(0,'.')
from scraper import geocode
U="https://services9.arcgis.com/Gh9awoU677aKree0/arcgis/rest/services/Florida_Statewide_Cadastral/FeatureServer/0/query"
def q(**k):
    t=time.time()
    try: r=json.load(urllib.request.urlopen(U+"?"+urllib.parse.urlencode({"f":"json","outFields":"PARCEL_ID,ALT_KEY,PHY_ADDR1","returnGeometry":"false",**k}),timeout=45)); f=[list(x["attributes"].values()) for x in r.get("features",[])]
    except Exception as e: f=str(e)
    return f,round(time.time()-t,1)
D=json.load(open('data/exports/master_list.json'))['records']
for c,n in (("columbia",22),("suwannee",71)):
    for r in [r for r in D if r['county']==c][:5]:
        s="".join(ch for ch in r['parcel_id'] if ch.isalnum()); print("==",c,r['parcel_id'],*q(where=f"CO_NO={n} AND PARCEL_ID LIKE '%{s}'"),flush=True)
C=[r for r in D if r['county']=='citrus']
items=[(r['property_address'],(lambda p:(p[0],p[1],p[2].split()[-1]))([x.strip() for x in r['property_address'].split(",")])) for r in C if r['property_address'].count(",")==2]
g=geocode._batch_lookup(items); print("== citrus placed",sum(1 for v in g.values() if v),"of",len(C),flush=True)
for r in C[:60:6]:
    v=g.get(r['property_address'])
    if not v: print("== citrus",r['parcel_id'],r['property_address'],"not placed"); continue
    la,lo=v; print("== citrus",r['parcel_id'],r['property_address'],*q(where=f"CO_NO=19 AND ALT_KEY='{r['parcel_id']}'",geometry=f"{lo-.006},{la-.006},{lo+.006},{la+.006}",geometryType="esriGeometryEnvelope",inSR=4326,spatialRel="esriSpatialRelIntersects"),flush=True)
