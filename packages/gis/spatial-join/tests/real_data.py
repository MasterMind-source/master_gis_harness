"""Project public-domain Natural Earth samples into explicit bounded business inputs.

Network fetching is outside this script. Its caller records source URL, license,
retrieval timestamp and SHA-256, then supplies the downloaded GeoJSON directory.
"""
import json
from pathlib import Path
import sys
from osgeo import ogr, osr
ogr.UseExceptions()


def convert(source, output, geometry, fields):
    data=ogr.Open(str(source));layer=data.GetLayer(0)
    ds=ogr.GetDriverByName('GPKG').CreateDataSource(str(output))
    srs=osr.SpatialReference();srs.ImportFromEPSG(4326)
    target=ds.CreateLayer('features',srs,geometry)
    for dest,_,typ in fields:target.CreateField(ogr.FieldDefn(dest,typ))
    excluded=[]
    for f in layer:
        geom=f.GetGeometryRef()
        if not geom.IsValid():
            excluded.append({"sourceFid":f.GetFID(),"reason":"invalid source geometry; excluded explicitly, no repair"})
            continue
        out=ogr.Feature(target.GetLayerDefn());out.SetFID(f.GetFID()+1)
        for dest,src,_ in fields:
            if f.IsFieldSetAndNotNull(src):out.SetField(dest,f.GetField(src))
            else:out.SetFieldNull(dest)
        geom=f.GetGeometryRef().Clone()
        if geometry==ogr.wkbMultiPolygon:geom=ogr.ForceToMultiPolygon(geom)
        out.SetGeometry(geom);target.CreateFeature(out)
    ds=None
    return excluded


def main(source,output):
    source=Path(source);output=Path(output)
    excluded=convert(source/'ne_110m_admin_0_countries.geojson',output/'countries.gpkg',ogr.wkbMultiPolygon,[('country','ADMIN',ogr.OFTString),('continent','CONTINENT',ogr.OFTString)])
    convert(source/'ne_110m_populated_places_simple.geojson',output/'places.gpkg',ogr.wkbPoint,[('place','name',ogr.OFTString),('population','pop_max',ogr.OFTInteger64)])
    (output/'selection.json').write_text(json.dumps({'excludedCountries':excluded,'policy':'exclude invalid source countries without repair, preserve all other geometries and selected attributes'},indent=2)+'\n')
    a=ogr.Open(str(output/'countries.gpkg'));b=ogr.Open(str(output/'places.gpkg'))
    # All-pairs, no QGIS index/filter used for this independent business oracle.
    expected={}
    for af in a.GetLayer(0):
        g=af.GetGeometryRef();b.GetLayer(0).ResetReading();pairs=[]
        for bf in b.GetLayer(0):
            if g.Intersects(bf.GetGeometryRef()):pairs.append({'fid':bf.GetFID(),'population':bf.GetField('population'),'place':bf.GetField('place')})
        expected[str(af.GetFID())]={'country':af.GetField('country'),'continent':af.GetField('continent'),'pairs':pairs}
    (output/'business-oracle.json').write_text(json.dumps(expected,indent=2)+'\n')


if __name__=='__main__':main(*sys.argv[1:])
