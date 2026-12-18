"""Print contiguous WGS84 sheets with synchronized interactive SVG views for two dates."""
from html import escape
import json
from pathlib import Path
import sys

from osgeo import gdal, ogr

gdal.UseExceptions()
ogr.UseExceptions()
job = json.load(sys.stdin)
o = job['options']
cols, rows, titles = o['columns'], o['rows'], o['titles']
path = Path(job['output'])
if (set(o) != {'columns', 'rows', 'titles'} or path.suffix != '.html' or type(cols) is not int or type(rows) is not int
        or not (cols > 0 and rows > 0 and cols*rows <= 64) or len(job['inputs']) != 2 or not isinstance(titles, list)
        or len(titles) != 2 or not all(isinstance(t, str) and 0 < len(t) <= 120 for t in titles)):
    raise ValueError('Invalid sheet layout')
layers = []
extents = []
count = 0
for source in job['inputs']:
    ds = gdal.OpenEx(source, gdal.OF_VECTOR, allowed_drivers=['GeoJSON', 'GPKG'])
    layer = ds.GetLayer(0)
    if (ds.GetLayerCount() != 1 or layer.GetSpatialRef().GetAuthorityCode(None) != '4326'
            or not 0 < layer.GetFeatureCount() <= job['maxFeatures']):
        raise ValueError('Expected a single WGS84 layer')
    extents.append(layer.GetExtent())
    symbols = []
    for feature in layer:
        geom = feature.GetGeometryRef()
        if not geom or geom.IsEmpty() or not geom.IsValid():
            raise ValueError('Invalid geometry')
        label = escape(' · '.join(str(k)+'='+str(v) for k, v in feature.items().items()))
        symbols.append((json.loads(geom.ExportToJson()), label))
        count += 1
    layers.append(symbols)
left, right, bottom, top = [func(a, b) for func, (a, b) in zip((min, max, min, max), zip(*extents))]
span = max(right-left, top-bottom, .001)
pad = span*.05
dx, dy = (right-left+2*pad)/cols, (top-bottom+2*pad)/rows


# Local coordinates keep small extents representable in the browser's SVG floats.
scale = 1000 / span


def point(x, y):
    return (float(x)-left+pad)*scale, (top+pad-float(y))*scale


def svg(geometry):
    kind, points = geometry['type'], geometry['coordinates']
    if kind.startswith('Multi'):
        return ''.join(svg(dict(type=kind[5:], coordinates=part)) for part in points)
    if kind == 'Point':
        x, y = point(*points[:2])
        return f'<circle cx="{x}" cy="{y}" r="{min(dx,dy)*scale/60}" stroke="none"/>'
    if kind not in ('Polygon', 'LineString'):
        raise ValueError('Unsupported geometry')
    rings = points if kind == 'Polygon' else [points]
    data = ' '.join('M'+' '.join('%g %g' % point(x, y) for x, y, *_ in ring) for ring in rings)
    fill = 'currentColor' if kind == 'Polygon' else 'none'
    return f'<path d="{data}" fill="{fill}" fill-rule="evenodd"/>'


html = """<!doctype html><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<title>Atlas</title><style>
body{margin:3%;font:16px system-ui;color:#17344a}section{break-after:page}
main{display:grid;grid-template-columns:1fr 1fr;gap:1rem}
svg{width:100%;max-height:65vh;overflow:hidden;background:#eff5f4;color:#176877;fill:currentColor;stroke:currentColor}
article+article svg{color:#a75529}path{vector-effect:non-scaling-stroke;stroke-width:2;fill-opacity:.32}
g:hover{color:#da3953;cursor:pointer}button{padding:.4rem 1rem;margin-right:.5rem}
@media print{nav{display:none}}</style>"""
for i in range(rows*cols):
    x, y = left-pad+(i%cols)*dx, -top-pad+(i//cols)*dy
    html += f'<section><h2>{i+1} / {rows*cols} · WGS 84 · {x:.5f}°, {-y:.5f}°</h2>'
    html += '<nav><button>+</button><button>−</button><button>Reset</button><output></output></nav><main>'
    for title, features in zip(titles, layers):
        html += f'<article><h3>{escape(title)}</h3><svg viewBox="{i%cols*dx*scale} {i//cols*dy*scale} {dx*scale} {dy*scale}">'
        html += ''.join(f'<g><title>{label}</title>{svg(geom)}</g>' for geom, label in features)
        html += '</svg></article>'
    html += '</main></section>'
html += """<script>
for(const sheet of document.querySelectorAll('section')){
 const maps=sheet.querySelectorAll('svg'), initial=maps[0].getAttribute('viewBox');
 sheet.querySelectorAll('button').forEach((b,i)=>b.onclick=()=>{
  const [x,y,w,h]=maps[0].getAttribute('viewBox').split(' ').map(Number), k=i?2:0.5;
  maps.forEach(m=>m.setAttribute('viewBox', i===2?initial:[x+w*(1-k)/2,y+h*(1-k)/2,w*k,h*k].join(' ')));
 });
 sheet.querySelectorAll('g').forEach(g=>g.onclick=()=>sheet.querySelector('output').textContent=g.querySelector('title').textContent);
}
</script>"""
if job.get('verify'):
    saved = path.read_text('utf-8')
    if saved != html:
        raise ValueError('Sheet readback mismatch')
    sheets = saved.count('<section>')
    print(json.dumps(dict(sheets=sheets, periods=saved.count('<svg ')/sheets,
                          featureCount=saved.count('<g>')/sheets, offline=True)))
else:
    path.write_text(html, encoding='utf-8')
