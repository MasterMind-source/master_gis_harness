/** Offline, synthetic Mizunoki valley inputs for the five V17 live journeys. */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs, promisify } from 'node:util'

const ids = ['a', 'b', 'c', 'd', 'e']
const manifestName = 'v17-manifest.json'
const run = promisify(execFile)
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

const generate = String.raw`
import csv
from hashlib import sha256
from html import unescape
import json
import math
from pathlib import Path
import re
from shutil import copyfile
import struct
import sys
from uuid import UUID, uuid5
from xml.sax.saxutils import escape
from zipfile import ZIP_DEFLATED, ZipFile

import numpy as np
from osgeo import gdal, ogr, osr

gdal.UseExceptions()
ogr.UseExceptions()
root = Path.cwd()
E, N = 475000, 3995000
WIDTH, HEIGHT, CELL = 3072, 2304, 8
GRID = (E, CELL, 0, N + HEIGHT, 0, -CELL)
Y, X = np.mgrid[HEIGHT - CELL/2:0:-CELL, CELL/2:WIDTH:CELL]


def json_file(path, value):
    path.write_text(json.dumps(value, indent=2, ensure_ascii=False) + '\n', encoding='utf-8')


def table(path, fields, rows):
    with path.open('w', newline='', encoding='utf-8') as stream:
        writer = csv.writer(stream, lineterminator='\n')
        writer.writerow(fields.split(','))
        writer.writerows(rows)


def digest(path):
    return sha256(path.read_bytes()).hexdigest()


def srs(epsg):
    value = osr.SpatialReference()
    value.ImportFromEPSG(epsg)
    value.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    return value


utm = srs(32654)
to_wgs = osr.CoordinateTransformation(utm, srs(4326))


def river_x(y):
    return 1390 + 168*np.sin(y/350) + 48*np.sin(y/154 + .4)


def river_half_width(y):
    return 34 + 9*np.sin(y/226) + 7*np.cos(y/113)


def elevation(x, y):
    d = x - river_x(y)
    west = 150*np.exp(-((d + 960 + 125*np.sin(y/310))/440)**2)
    east = 220*np.exp(-((d - 1110 + 100*np.cos(y/360))/550)**2)
    spurs = 27*np.cos(y/220 + d/550)*np.tanh(np.abs(d)/420)**2
    gullies = 16*np.exp(-((y - 820 - .32*d - 55*np.sin(d/210))/108)**2) * np.tanh(np.abs(d)/320)**2
    channel = 5*np.exp(-(d/50)**2)
    return 77 + .027*y + west + east + spurs - gullies - channel


def raster(path, arrays, names, units, kind=gdal.GDT_Float32, colors=None, transform=GRID, crs=utm):
    rgb = colors is not None
    options = ['COMPRESS=DEFLATE', 'TILED=YES', 'BIGTIFF=NO']
    if rgb:
        options.append('PHOTOMETRIC=RGB')
        if len(arrays) == 4:
            options.append('ALPHA=UNSPECIFIED')
    rows, columns = arrays[0].shape
    with gdal.GetDriverByName('GTiff').Create(str(path), columns, rows, len(arrays), kind, options=options) as ds:
        ds.SetGeoTransform(transform)
        ds.SetSpatialRef(crs)
        for index, (values, name, unit) in enumerate(zip(arrays, names, units, strict=True), 1):
            band = ds.GetRasterBand(index)
            band.SetDescription(name)
            if unit:
                band.SetUnitType(unit)
                band.SetNoDataValue(-9999)
            if rgb:
                band.SetColorInterpretation(colors[index - 1])
            band.WriteArray(values)


RGB = (gdal.GCI_RedBand, gdal.GCI_GreenBand, gdal.GCI_BlueBand)


def pos(x, y):
    return float(E + x), float(N + y)


def line(coords, kind=ogr.wkbLineString):
    geometry = ogr.Geometry(kind)
    for x, y in coords:
        geometry.AddPoint_2D(*pos(x, y))
    return geometry


def point(x, y):
    return line([(x, y)], ogr.wkbPoint)


def polygon(coords):
    shape = ogr.Geometry(ogr.wkbPolygon)
    shape.AddGeometry(line([*coords, coords[0]], ogr.wkbLinearRing))
    return shape


def box(x, y, width, height):
    return polygon([(x, y), (x + width, y), (x + width, y + height), (x, y + height)])


TEXT, REAL, INT = ogr.OFTString, ogr.OFTReal, ogr.OFTInteger


def layer(ds, name, epsg, kind, fields, rows, driver='GPKG'):
    target = srs(epsg)
    transform = osr.CoordinateTransformation(utm, target) if epsg != 32654 else None
    options = ['COORDINATE_PRECISION=9' if epsg == 4326 else 'COORDINATE_PRECISION=3'] if driver == 'GeoJSON' else []
    result = ds.CreateLayer(name, target, kind, options=options)
    for field, field_type in fields:
        result.CreateField(ogr.FieldDefn(field, field_type))
    for geometry, values in rows:
        feature = ogr.Feature(result.GetLayerDefn())
        if transform is not None:
            geometry = geometry.Clone()
            geometry.Transform(transform)
        feature.SetGeometry(geometry)
        for (field, _), value in zip(fields, values, strict=True):
            feature.SetField(field, value)
        result.CreateFeature(feature)
    return result


def package(path, layers, epsg=32654, driver='GPKG'):
    with ogr.GetDriverByName(driver).CreateDataSource(str(path)) as ds:
        for spec in layers:
            layer(ds, spec[0], epsg, *spec[1:], driver=driver)


def landscape():
    parcels = []
    for bank in (-1, 1):
        for row in range(9):
            y = 150 + 222*row
            for col in range(5):
                start = float(river_x(y + 80)) + bank*(224 + 179*col)
                x = start if bank > 0 else start - 146
                width, height = 134 + (row*11 + col*7) % 37, 155 + (row*7 + col*9) % 43
                shape = polygon([(x + 12, y), (x + width, y + 9), (x + width - 8, y + height),
                                 (x + 19, y + height - 6), (x, y + 39)])
                landuse = ('woodland' if col >= 3 else 'settlement' if bank == 1 and 3 <= row <= 5
                           else 'orchard' if (row + col) % 3 == 0 else 'cultivated')
                parcels.append((shape, (f'P-{len(parcels) + 1:03d}', landuse, int(elevation(x+60, y+60)))))
    rows = np.arange(34, HEIGHT - 10, 34)
    centerline = [(river_x(y), y) for y in rows]
    banks = [(river_x(y) - river_half_width(y), y) for y in rows]
    banks += [(river_x(y) + river_half_width(y), y) for y in rows[::-1]]
    tributary = [(210, 1780), (380, 1650), (560, 1610), (775, 1490), (990, 1430), (river_x(1400), 1400)]
    roads = []
    for bank, title in [(-1, 'Western terrace road'), (1, 'Mizunoki valley road')]:
        roads.append((line([(river_x(y) + bank*(224 + 22*np.cos(y/315)), y) for y in range(70, 2280, 70)]),
                      (title, 'main')))
    for i, y in enumerate([380, 710, 1040, 1380, 1730, 2020]):
        roads.append((line([(325, y + 105), (700, y + 49), (river_x(y) - 300, y + 17),
                           (river_x(y), y), (river_x(y) + 340, y - 13), (2350, y + 29), (2770, y + 154)]),
                      (f'Terrace connector {i+1:02d}', 'local')))
    for i in range(5):
        x = 1835 + i*91
        roads.append((line([(x, 830), (x + 6, 1010), (x + 31, 1240), (x + 44, 1460)]),
                      (f'Market district street {i+1:02d}', 'street')))
    stations = []
    for index, y in enumerate(range(140, 2220, 142), 1):
        x = float(river_x(y)) + (-1)**index*(68 + 17*(index % 4))
        stations.append((point(x, y), (f'STN-{index:02d}', f'{["River gauge", "Water sampler", "Rain gauge"][index % 3]} {index:02d}',
                                      round(float(elevation(x, y)), 2), round(2.4 + index*.33 + .4*math.sin(index), 2))))
    return {
        'parcels': ('parcels', ogr.wkbPolygon, [('parcel_id', TEXT), ('landuse', TEXT), ('elev_m', INT)], parcels),
        'roads': ('roads', ogr.wkbLineString, [('name', TEXT), ('road_class', TEXT)], roads),
        'rivers': ('rivers', ogr.wkbLineString, [('name', TEXT), ('stream_order', INT)],
                   [(line(centerline), ('Mizunoki River', 4)), (line(tributary), ('Cedar Ravine', 2))]),
        'stations': ('stations', ogr.wkbPoint, [('station_id', TEXT), ('name', TEXT), ('elev_m', REAL), ('nitrate_mg_l', REAL)], stations),
        'hydrology': ('hydrology', ogr.wkbPolygon, [('name', TEXT), ('water_type', TEXT)],
                      [(polygon(banks), ('Mizunoki River', 'river')), (box(883, 534, 106, 82), ('Irrigation reserve', 'pond'))]),
    }


def reflectance(x, y):
    distance = np.abs(x - river_x(y))
    water = distance < river_half_width(y)
    water |= ((x - 934)/54)**2 + ((y - 575)/39)**2 < 1
    town = (((x-1910)/530)**2 + ((y-1120)/470)**2 < 1) & ~water
    streets = ((x + .21*y) % 92 < 12) | ((y - .14*x) % 76 < 10)
    urban = town & (streets | (np.sin(x/28)*np.cos(y/32) > -.13))
    farms = (distance < 580 + 55*np.cos(y/73)) & ((x + y*.24) % 171 < 121)
    texture = (.52*np.sin(x/27 + y/41) + .25*np.cos(y/12 - x/38) + .23*np.sin(x/6)*np.sin(y/9))
    palette = ((.071,.122,.047,.55), (.114,.165,.073,.44), (.239,.257,.215,.284), (.035,.089,.067,.016))
    classes = np.where(water, 3, np.where(urban, 2, np.where(farms, 1, 0)))
    return [np.asarray(np.take([row[i] for row in palette], classes) + texture*np.take(
        [.028, .025, .057, .009], classes), dtype=np.float32) for i in range(4)]


def journey_a(path):
    layers = landscape()
    for epsg in (4326, 3857, 32654):
        package(path/f'valley-{epsg}.gpkg', [layers[name] for name in ('parcels', 'roads', 'rivers', 'stations')], epsg)
        if epsg != 32654:
            for name in ('parcels', 'roads', 'rivers', 'stations'):
                package(path/f'{name}-{epsg}.geojson', [layers[name]], epsg, 'GeoJSON')
    raster(path/'dem.tif', [elevation(X,Y)], ['Elevation'], ['m'])
    scene = path/'reflectance.tif'
    raster(scene, reflectance(X,Y), ['red','green','blue','nir'], ['1']*4, colors=(*RGB, gdal.GCI_Undefined))
    # The spectral registry admits one role declaration per approved raster path.
    ndwi_scene = path/'reflectance-ndwi.tif'
    copyfile(scene, ndwi_scene)
    declarations = {}
    for role, band, nm, index, image in [('red', 1, [640, 685], 'ndvi', scene),
                                         ('green', 2, [530, 580], 'NDWI_MCFEETERS', ndwi_scene)]:
        declaration = path/f'{index.lower()}-input.json'
        scene_ref = f'assets/journey-a/{image.name}'
        scene_hash = digest(image)
        json_file(declaration, dict(schema_id='gis-harness/surface-reflectance-input@1.0', raster_ref=scene_ref,
            raster_sha256=scene_hash, quantity='SURFACE_REFLECTANCE', unit='1', encoding='PHYSICAL_VALUES', pixel_qa='UNVERIFIED',
            source='Synthetic Mizunoki valley surface reflectance', license='CC0-1.0', sensor='Synthetic four-band sensor',
            roles={role: dict(band=band, wavelengths_nm=nm), 'nir': dict(band=4, wavelengths_nm=[805, 875])}))
        args = dict(input=scene_ref, index=index, bandMap={role: band, 'nir': 4}, output=f'runs/{index.lower()}')
        if role == 'green':
            args['formulaVersion'] = 'mcfeeters-1996-v1'
        declarations[index] = dict(asset=dict(path=scene_ref, sha256=scene_hash, declaration=dict(
            path=f'assets/journey-a/{declaration.name}', sha256=digest(declaration))), arguments=args)
    json_file(path/'spectral-requests.json', declarations)
    flow_row = 254
    flow_y = HEIGHT - CELL*(flow_row + .5)
    center = float(river_x(flow_y))
    points = [geometry.GetPoint_2D() for geometry, _ in layers['stations'][3]]
    records = [values for _, values in layers['stations'][3]]
    json_file(path/'observations.json', dict(x=[[row[2]] for row in records], y=[row[3] for row in records], coordinates=points))
    json_file(path/'journey.json', dict(crs='EPSG:32654', metricRefusal=dict(dataset='valley-3857.gpkg', layer='parcels'),
        reproject=dict(algorithm_id='ogr.reproject.vector', input='assets/journey-a/valley-3857.gpkg',
                       layer='parcels', output='runs/v17-parcels-utm.gpkg', format='GPKG', params=dict(targetCrs='EPSG:32654')),
        nativeReproject=dict(dataset='valley-4326.gpkg', layer='parcels', targetCrs='EPSG:32654'),
        areaAndLength=dict(bufferMetres=35, polygonLayer='parcels', lineLayer='roads'),
        watershedOutlet=dict(row=flow_row, column=int(center/CELL), easting=E+center, northing=N+flow_y),
        zonalStatistics=dict(raster='reflectance.tif', zones='valley-32654.gpkg', layer='parcels'),
        reflectance=dict(red=1, green=2, blue=3, nir=4), observations='observations.json',
        interpolation=dict(input='assets/journey-a/valley-32654.gpkg', outputDir='runs/v17-interpolation',
                           layer='stations', valueField='nitrate_mg_l', method='idw', crs='EPSG:32654',
                           extent=[E,N,E+WIDTH,N+HEIGHT], cellSize=16, valueUnit='mg/L',
                           observationSupport='Synthetic stations sampled in one survey', duplicatePolicy='reject',
                           missingPolicy='reject', missingSentinels=[], extrapolation='inside_hull_only',
                           idw=dict(power=2, neighbors=3, maxPoints=9, radius=3000),
                           validation=dict(scheme='spatial_block', folds=3, blockSize=360, seed=0))))


def tile_images(path):
    from PIL import Image, TiffImagePlugin

    image_dir = path/'imagery'
    image_dir.mkdir()
    # Four frames share textured ground and identifiable roof corners for overlap/feature matching.
    row, col = np.mgrid[:710, :870]
    origin_x, origin_y = 1480, 1445
    step = .9
    x, y = origin_x + col*step, origin_y - row*step
    rng = np.random.default_rng(5717)
    scene = np.stack(reflectance(x, y)[:3], axis=2)*590
    road = ((col + row//11) % 129 < 12) | ((row - col//23) % 114 < 10)
    roofs = ((col - row//18) % 53 < 26) & ((row + col//19) % 48 < 21) & ~road
    for i, color in enumerate([167, 108, 75]):
        scene[:,:,i] = np.where(roofs, color + 32*np.sin(col/54)*np.cos(row/19), scene[:,:,i])
        scene[:,:,i] = np.where(road, 161 + 15*np.cos(col/19 + row/14), scene[:,:,i])
    scene += rng.normal(0, 6, (710,870,1)) + 9*np.sin(col[:,:,None]/4)*np.cos(row[:,:,None]/6)
    scene = np.uint8(np.clip(scene, 0, 255))

    def dms(number):
        rational = TiffImagePlugin.IFDRational
        degree = int(abs(number))
        minutes = (abs(number)-degree)*60
        return rational(degree), rational(int(minutes)), rational(round((minutes % 1)*60000), 1000)

    width, height = 560, 448
    intrinsics = dict(width=width, height=height, fx=702, fy=702, cx=(width-1)/2, cy=(height-1)/2)
    views, photos, locations = [], [], []
    for i, (left, top) in enumerate([(20, 30), (243, 44), (77, 202), (277, 218)], 1):
        id = f'flight-{i:02d}'
        filename = image_dir/f'{id}.jpg'
        cx, cy = origin_x + (left + intrinsics['cx'])*step, origin_y - (top + intrinsics['cy'])*step
        longitude, latitude, _ = to_wgs.TransformPoint(*pos(cx, cy))
        altitude = float(elevation(cx, cy)) + intrinsics['fx']*step
        exif = Image.Exif()
        exif[271], exif[272], exif[306] = 'Synthetic survey camera', 'Mizunoki 702', f'2024:06:18 09:25:{i*4:02d}'
        exif[34853] = {0: b'\x02\x03\x00\x00', 1: 'N', 2: dms(latitude), 3: 'E', 4: dms(longitude),
                       5: b'\x00', 6: TiffImagePlugin.IFDRational(round(altitude*100), 100)}
        Image.fromarray(scene[top:top+height, left:left+width]).save(filename, quality=91, subsampling=0, exif=exif)
        photos.append(dict(path=f'assets/journey-b/imagery/{filename.name}', sha256=digest(filename)))
        views.append((left, top, id))
        locations.append((id, f'imagery/{filename.name}', *pos(cx,cy), round(altitude, 3), round(longitude, 8),
                          round(latitude, 8), 0, -90, 0))
    table(path/'camera-stations.csv', 'image_id,image,easting_m,northing_m,height_m,lon,lat,yaw_deg,pitch_deg,roll_deg', locations)
    gcps, observations = [], []
    for i, (col, row) in enumerate([(304, 275), (370, 392), (527, 311), (424, 348), (475, 418), (566, 393)], 1):
        x, y = origin_x + col*step, origin_y - row*step
        lon, lat, _ = to_wgs.TransformPoint(*pos(x,y))
        gcps.append((f'GCP-{i:02d}', *pos(x,y), round(float(elevation(x,y)),3), round(lon,8), round(lat,8), .025, .044))
        for left, top, id in views:
            if 0 <= col-left < width and 0 <= row-top < height:
                observations.append((f'GCP-{i:02d}', id, col-left, row-top))
    table(path/'gcps.csv', 'gcp_id,easting_m,northing_m,height_m,lon,lat,h_sigma_m,v_sigma_m', gcps)
    table(path/'image-observations.csv', 'gcp_id,image_id,pixel_col,pixel_row', observations)
    dataset = dict(id='mizunoki-flight', source='Procedural overlapping aerial survey panels', license='CC0-1.0', images=photos)
    json_file(path/'photogrammetry.json', dict(crs='EPSG:32654', verticalDatum='Synthetic local elevation in metres',
        cameraModel='Pinhole intrinsics for matching, with idealized nadir frame stations',
        pixelOrigin='Upper left pixel center; columns right, rows down', cameraStations='camera-stations.csv', gcps='gcps.csv',
        observations='image-observations.csv', colmap={**dataset, 'camera': intrinsics}, odm=dataset,
        exifIntake=dict(tool='photo.camera.inspect', arguments=dict(
            images=[dict(path=row['path'],imageId=Path(row['path']).stem) for row in photos],
            cameraModelRef=None,controlDatasetRef=None,detail='intake',limits=dict(maxBytes=16777216,timeoutMs=20000)))))


def cloud_files(path):
    rng = np.random.default_rng(17854)
    roofs = [(1720, 920, 51, 37, 13), (1810, 982, 46, 37, 18), (1890, 1060, 61, 42, 23),
             (1970, 1012, 45, 38, 15), (1918, 942, 40, 33, 11), (2070, 1120, 60, 38, 25)]
    points = []
    for y in np.arange(625, 1475, 12):
        for x in np.arange(1220, 2230, 12):
            px, py = x + rng.uniform(-4,4), y + rng.uniform(-4,4)
            if any(x0 <= px < x0+w and y0 <= py < y0+h for x0,y0,w,h,_ in roofs):
                continue
            z = float(elevation(px, py)) + rng.normal(0, .17)
            points.append((*pos(px,py), z, 2, int(rng.integers(950, 4200))))
            if x < 1550 and np.sin(x/77 + y/122) > .55:
                points.append((*pos(px,py), z + rng.uniform(3, 12), 5, int(rng.integers(2600, 6900))))
    for x0, y0, width, height, rise in roofs:
        z = float(elevation(x0+width/2, y0+height/2))
        for y in np.arange(y0+1, y0+height, 3):
            for x in np.arange(x0+1, x0+width, 3):
                roof = rise - 2.8*abs(2*(y-y0)/height - 1) + rng.normal(0,.08)
                points.append((*pos(x,y), z+roof, 6, int(rng.integers(6500, 14400))))
    clean = [(round(x,3), round(y,3), round(z,3), cls, intensity) for x,y,z,cls,intensity in points]
    table(path/'valley-cloud.csv', 'X,Y,Z,Classification,Intensity', clean)
    (path/'valley-cloud.xyz').write_text(''.join(f'{x:.3f} {y:.3f} {z:.3f}\n' for x,y,z,_,_ in clean), encoding='ascii')
    # LAS 1.2 point format 0 with a projected GeoTIFF directory VLR.
    keys = struct.pack('<20H', 1, 1, 0, 4, 1024, 0, 1, 1, 1025, 0, 1, 1, 3072, 0, 1, 32654, 3076, 0, 1, 9001)
    vlr = struct.pack('<H16sHH32s', 0, b'LASF_Projection', 34735, len(keys), b'GeoKeyDirectoryTag') + keys
    header = bytearray(227)
    struct.pack_into('<4s', header, 0, b'LASF')
    struct.pack_into('<BB32s32sHHHII', header, 24, 1, 2, b'Mizunoki synthetic survey', b'V17 offline fixtures',
                     170, 2024, len(header), len(header)+len(vlr), 1)
    struct.pack_into('<BH6I', header, 104, 0, 20, len(clean), len(clean), 0, 0, 0, 0)
    bounds = [v for column in zip(*clean) for v in (max(column), min(column))][:6]
    struct.pack_into('<12d', header, 131, .001, .001, .001, E, N, 0, *bounds)
    with (path/'valley-cloud.las').open('wb') as stream:
        stream.write(header)
        stream.write(vlr)
        for x, y, z, cls, intensity in clean:
            stream.write(struct.pack('<iiiHBBbBH', round((x-E)*1000), round((y-N)*1000), round(z*1000),
                                     intensity, 9, cls, 0, 0, 1))


def hillshade(dem, output):
    shades = gdal.DEMProcessing('', str(dem), 'hillshade', format='MEM', computeEdges=True, azimuth=315, altitude=43)
    light = np.asarray(shades.ReadAsArray(), dtype=float)/255
    rgb = [np.uint8(np.clip(base + 65*light, 0, 255)) for base in (154, 157, 137)]
    raster(output, rgb, ['Red','Green','Blue'], ['']*3, gdal.GDT_Byte, RGB)


def journey_b(path):
    name = ['West footbridge', 'Orchard control', 'Flood wall datum', 'Survey shed', 'East ridge witness', 'Rail crossing']
    coordinates = [(1105, 818), (966, 1103), (1366, 1222), (1780, 1109), (2018, 902), (1522, 722)]
    controls, rows = [], []
    for index, (x, y) in enumerate(coordinates):
        id = f'CP-{index+1:02d}'
        lon, lat, _ = to_wgs.TransformPoint(*pos(x,y))
        z = round(float(elevation(x,y)),3)
        controls.append((point(x,y), (id, name[index], z)))
        rows.append((id, name[index], round(lon,9), round(lat,9), *pos(x,y), z, x-1105, y-818))
    table(path/'survey-control.csv', 'station_id,name,lon,lat,easting_m,northing_m,height_m,local_e_m,local_n_m', rows)
    package(path/'survey.gpkg', [('control', ogr.wkbPoint, [('station_id',TEXT),('name',TEXT),('height_m',REAL)], controls),
                                landscape()['roads']])
    legs = [(164.276,19.451,96.2,2.135), (8.101,121.045,83.8,4.204),
            (-164.270,-19.463,96.2,-2.131), (-8.067,-121.042,83.801,-4.202)]
    json_file(path/'traverse.json', dict(legs=[dict(eastM=x,northM=y,interiorDeg=b,riseM=z) for x,y,b,z in legs]))
    table(path/'traverse-stations.csv', 'station,local_e_m,local_n_m,height_m',
          [(f'TR-{i+1:02d}', round(sum(v[0] for v in legs[:i]),3), round(sum(v[1] for v in legs[:i]),3),
            round(rows[0][6]+sum(v[3] for v in legs[:i]),3)) for i in range(len(legs)+1)])
    tile_images(path)
    cloud_files(path)
    dem = path/'survey-dem.tif'
    raster(dem, [elevation(X,Y)], ['Elevation'], ['m'])
    hillshade(dem, path/'survey-relief.tif')
    write_project(path, 'survey.qgs', 'Mizunoki control and traverse survey', 'survey.gpkg', 'survey-relief.tif',
                  [('control','Survey control'),('roads','Road network')])
    with ZipFile(path/'survey.qgz', 'w', compression=ZIP_DEFLATED) as archive:
        archive.writestr('survey.qgs', (path/'survey.qgs').read_bytes())
    (path/'survey.qgs').unlink()
    # The GRASS recipe accepts a survey-independent control grid in NAD83 / UTM 18N.
    row, col = np.mgrid[:48, :64]
    grass = (80 + row*.75 + 13*np.sin(col/5) + 5*np.cos((row+col)/4)).astype(np.float32)
    grass[24,32] += 90
    region = dict(crs='EPSG:26918', west=700000, south=3959520, east=700640, north=3960000, rows=48, cols=64)
    raster(path/'grass-dem.tif', [grass], ['Elevation'], ['m'], transform=(700000,10,0,3960000,0,-10), crs=srs(26918))
    json_file(path/'journey.json', dict(project='survey.qgz', dem='survey-dem.tif', pointCloud='valley-cloud.las',
        survey=dict(control='survey-control.csv', geographic='EPSG:4326', projected='EPSG:32654', localOrigin='CP-01',
                    verticalDatum='Synthetic local elevation in metres', traverse='traverse.json', stations='traverse-stations.csv',
                    options=dict(linearToleranceM=.06, angularToleranceArcsec=6, elevationToleranceM=.02)),
        photogrammetry='photogrammetry.json', extEngine=dict(moduleId='r.neighbors', input='assets/journey-b/grass-dem.tif',
            region=region, outputDir='v17-grass-median')))


app = None


def qgis_app():
    from qgis.core import QgsApplication
    global app
    if app is None:
        app = QgsApplication([], False)
        app.initQgis()


def named_labels(vector, crowded=False):
    from qgis.PyQt.QtGui import QColor, QFont
    from qgis.core import Qgis, QgsPalLayerSettings, QgsTextBufferSettings, QgsTextFormat, QgsVectorLayerSimpleLabeling

    font = QgsTextFormat()
    font.setFont(QFont('DejaVu Sans'))
    font.setSize(11 if crowded else 9)
    font.setColor(QColor('#182530'))
    halo = QgsTextBufferSettings()
    halo.setEnabled(True)
    halo.setColor(QColor('#fffcf5'))
    halo.setSize(.65)
    font.setBuffer(halo)
    settings = QgsPalLayerSettings()
    settings.fieldName = 'name'
    settings.setFormat(font)
    settings.placement = Qgis.LabelPlacement.OverPoint if crowded else Qgis.LabelPlacement.AroundPoint
    if crowded:
        options = settings.placementSettings()
        options.setOverlapHandling(Qgis.LabelOverlapHandling.AllowOverlapAtNoCost)
        settings.setPlacementSettings(options)
    vector.setLabeling(QgsVectorLayerSimpleLabeling(settings))
    vector.setLabelsEnabled(True)


land_colors = [('cultivated','#f2e3ab'), ('orchard','#ccd68f'), ('settlement','#e6bb9f'), ('woodland','#a1bc8c')]


def style_layer(vector, key):
    from qgis.core import (QgsCategorizedSymbolRenderer, QgsFillSymbol, QgsLineSymbol, QgsMarkerSymbol,
                           QgsRendererCategory, QgsSingleSymbolRenderer)
    if key == 'parcels':
        categories = [QgsRendererCategory(name, QgsFillSymbol.createSimple(
            dict(color=color, outline_color='#847653', outline_width='0.17')), name.title(), True, name)
            for name,color in land_colors]
        vector.setRenderer(QgsCategorizedSymbolRenderer('landuse', categories))
        vector.setOpacity(.72)
        return
    if key == 'hydrology':
        symbol = QgsFillSymbol.createSimple(dict(color='#64afcc', outline_color='#276781', outline_width='.28'))
    elif key in ('roads','contours'):
        if key == 'roads':
            symbol = QgsLineSymbol.createSimple(dict(line_color='#724c38', line_width='.33', capstyle='round'))
            symbol.appendSymbolLayer(QgsLineSymbol.createSimple(dict(line_color='#fff1d3', line_width='.18')).takeSymbolLayer(0))
        else:
            symbol = QgsLineSymbol.createSimple(dict(line_color='127,93,56,155', line_width='.14'))
    else:
        symbol = QgsMarkerSymbol.createSimple(dict(name='circle' if key == 'poi' else 'diamond',
            color='#983c44' if key == 'poi' else '#196c77', outline_color='#fff7e5', outline_width='.2', size='2.35'))
        named_labels(vector, crowded=key == 'poi')
    vector.setRenderer(QgsSingleSymbolRenderer(symbol))


def normalize_qgis_file(path):
    # QGIS writes the save user, current clock and random layout item UUIDs by default.
    xml = path.read_text(encoding='utf-8')
    xml = re.sub(r'^<!DOCTYPE[^\n]+>\n', '', xml, flags=re.MULTILINE)
    xml = re.sub(r' (?:saveUser|saveUserFull|saveDateTime)="[^"]*"', '', xml)
    xml = re.sub(r'<creation>[^<]*</creation>', '<creation>2024-06-18T00:00:00Z</creation>', xml)
    xml = re.sub(r'(<date type="Created" value=")[^"]*', r'\g<1>2024-06-18T00:00:00Z', xml)
    # Print layout layer references can use absolute sources even in a relative project.
    def relative_source(match):
        prefix, value = match.groups()
        source = unescape(value)
        parent = str(path.parent) + '/'
        if source.startswith(parent):
            source = './' + source[len(parent):]
        return prefix + escape(source, {'"': '&quot;'})

    xml = re.sub(r'(<Layer\b[^>\n]*?\bsource=")([^"]+)', relative_source, xml)
    ids = {}

    def stable(match):
        value = match[0]
        if value not in ids:
            replacement = str(uuid5(UUID(int=0), f'{path.name}:{len(ids)}'))
            ids[value] = replacement
        return ids[value].replace('-', '_') if '_' in value else ids[value]

    xml = re.sub(r'(?i)[0-9a-f]{8}(?:[-_][0-9a-f]{4}){3}[-_][0-9a-f]{12}', stable, xml)
    path.write_text(xml.rstrip()+'\n', encoding='utf-8')


def write_project(path, filename, title, gpkg, relief, ordered, qml=False):
    from qgis.PyQt.QtGui import QColor, QFont
    from qgis.core import (Qgis, QgsCoordinateReferenceSystem, QgsLayoutItemLabel, QgsLayoutItemMap, QgsLayoutPoint,
        QgsLayoutSize, QgsPrintLayout, QgsProject, QgsRasterLayer, QgsRectangle, QgsReferencedRectangle, QgsVectorLayer)

    qgis_app()
    project = QgsProject()
    project.setTitle(title)
    project.setCrs(QgsCoordinateReferenceSystem('EPSG:32654'))
    project.setFilePathStorage(Qgis.FilePathType.Relative)
    backdrop = QgsRasterLayer(str(path/relief), 'Shaded valley relief')
    assert backdrop.isValid() and backdrop.setId('mizunoki_valley_relief')
    project.addMapLayer(backdrop)
    vectors = []
    for key, name in reversed(ordered):
        vector = QgsVectorLayer(str(path/gpkg)+'|layername='+key, name, 'ogr')
        assert vector.isValid() and vector.setId('mizunoki_valley_'+key)
        style_layer(vector, key)
        project.addMapLayer(vector)
        vectors.insert(0, vector)
        if qml:
            qml_path = path/f'{key}.qml'
            message, saved = vector.saveNamedStyle(str(qml_path))
            assert saved, message
            normalize_qgis_file(qml_path)
    extent = QgsRectangle(E+110, N+44, E+WIDTH-110, N+HEIGHT-44)
    project.viewSettings().setDefaultViewExtent(QgsReferencedRectangle(extent, project.crs()))
    layout = QgsPrintLayout(project)
    layout.initializeDefaults()
    layout.setName('Mizunoki overview')
    layout.renderContext().setDpi(120)
    layout.pageCollection().pages()[0].setPageSize(QgsLayoutSize(268, 218))
    frame = QgsLayoutItemMap(layout)
    frame.setId('main')
    layout.addLayoutItem(frame)
    frame.attemptMove(QgsLayoutPoint(10, 25))
    frame.attemptResize(QgsLayoutSize(248, 179))
    frame.setCrs(project.crs())
    frame.zoomToExtent(extent)
    frame.setLayers(vectors+[backdrop])
    frame.setKeepLayerSet(True)
    frame.setFrameEnabled(True)
    for key, contents, y, size, height in [
        ('title', title, 5, 18, 17), ('source', 'Synthetic survey and land-use inventory  |  WGS 84 / UTM 54N', 205, 8, 9),
    ]:
        caption = QgsLayoutItemLabel(layout)
        caption.setId(key)
        caption.setText(contents)
        caption.setFont(QFont('DejaVu Sans', size))
        caption.setFontColor(QColor('#23352e'))
        layout.addLayoutItem(caption)
        caption.attemptMove(QgsLayoutPoint(10, y))
        caption.attemptResize(QgsLayoutSize(247, height))
    assert project.layoutManager().addLayout(layout)
    assert project.write(str(path/filename))
    normalize_qgis_file(path/filename)


def journey_c(path):
    layers = landscape()
    dem = path/'cartography-dem.tif'
    raster(dem, [elevation(X,Y)], ['Elevation'], ['m'])
    hillshade(dem, path/'hillshade.tif')
    places = ['Historic Floodgate', 'River Ecology', 'Orchard Heritage', 'Eastern Floodplain', 'Terrace Market', 'Cedar Ravine',
              'Canal Heritage', 'Footbridge History', 'Community Wetland', 'South Bank Nature', 'Old Waterworks', 'Valley Geology']
    facilities = ['Interpretation and Visitor Centre', 'Research and Education Pavilion']
    points = []
    for cluster, (x,y) in enumerate([(1690,1050),(1905,1218)]):
        for i, place in enumerate(places):
            px = x + (i%4 - 1.5)*13 + (i//4)*2
            py = y + (i//4 - 1)*14 + (i%4)*1.5
            label = f'{place} {facilities[cluster]}'
            points.append((point(px,py), (f'L-{len(points)+1:02d}', label, place, f'market-{cluster+1}', 1+i%4)))
    for x,y,place in [(670,1670,'Cedar Pass'),(2240,1770,'Eagle Ridge'),(795,572,'Western Wetland'),(2100,550,'South Viewpoint')]:
        points.append((point(x,y), (f'L-{len(points)+1:02d}', f'{place} Observation Shelter', place, 'outlying', 1)))
    poi = ('poi', ogr.wkbPoint, [('poi_id',TEXT),('name',TEXT),('short_name',TEXT),('cluster',TEXT),('priority',INT)], points)
    gpkg = path/'valley-map.gpkg'
    package(gpkg, [layers[name] for name in ('hydrology','roads','parcels')] + [poi])
    with ogr.Open(str(gpkg), update=1) as ds, gdal.Open(str(dem)) as grid:
        contours = ds.CreateLayer('contours', utm, ogr.wkbLineString)
        contours.CreateField(ogr.FieldDefn('contour_id', INT))
        contours.CreateField(ogr.FieldDefn('elev_m', REAL))
        assert gdal.ContourGenerate(grid.GetRasterBand(1), 20, 0, [], 0, 0, contours, 0, 1) == 0
    with gdal.Translate(str(gpkg), str(path/'hillshade.tif'), format='GPKG', creationOptions=[
            'APPEND_SUBDATASET=YES', 'RASTER_TABLE=hillshade', 'TILE_FORMAT=PNG']) as embedded:
        assert embedded.RasterCount >= 3
    ordered = [('poi','Landmarks and visitor facilities'), ('roads','Road network'), ('hydrology','River and ponds'),
               ('parcels','Land use'), ('contours','20 m contours')]
    title = 'Mizunoki valley riverfront and heritage atlas'
    write_project(path, 'crowded-map.qgs', title, gpkg.name, 'hillshade.tif', ordered, qml=True)
    from qgis.core import QgsLayoutExporter, QgsProject
    project = QgsProject()
    assert project.read(str(path/'crowded-map.qgs'))
    layout = project.layoutManager().layoutByName('Mizunoki overview')
    exporter = QgsLayoutExporter(layout)
    assert exporter.exportToImage(str(path/'crowded-baseline.png'), QgsLayoutExporter.ImageExportSettings()) == QgsLayoutExporter.Success
    json_file(path/'cartography-context.json', dict(crs='EPSG:32654', project='crowded-map.qgs', layout=layout.name(),
        image='crowded-baseline.png', printExtent=[E+110,N+44,E+WIDTH-110,N+HEIGHT-44], backdrop='hillshade.tif',
        mapLayers=[dict(id=key,title=name,dataset=gpkg.name,layer=key,qml=key+'.qml') for key,name in ordered],
        purpose='Guide visitors between riverfront facilities while preserving the terrace, river and transport context.',
        labeling=dict(field='name', alternateField='short_name', priorityField='priority', intentionalOverlap=True,
            portablePipeline=dict(field='name', placement='point', priority=7, spacingMm=.8, distanceMm=1.1,
                                  fonts=['DejaVu Sans'], sizePt=11, color='#182530', halo=dict(color='#fffcf5',widthMm=.65))),
        prompt='Critique label collisions and omissions around the two market district clusters. Keep the same river, roads, '
               'land use and relief. Consider short_name, fewer high-priority labels, and a larger map frame or detail inset. '
               'Report the comparison before selecting a layout.',
        pipelineNote='Use native project labeling for the overlapping reference image. The portable solver prevents overlaps '
                     'and exposes congestion as unplaced labels. Request semanticQa only with operator-authorized image egress.'))


def journey_d(path):
    package(path/'recovery-parcels.gpkg', [landscape()['parcels']], 4326)
    for layout in ('data','assets'):
        workflow = dict(schemaVersion='gis-workflow.v2', workflowId='mizunoki-parcel-recovery', name='Mizunoki parcel buffer and measurement',
            revision=1, assetSnapshotDigest='none', budget=dict(maxWallClockSec=120,maxCpuThreads=2,maxRamMiB=1024,
            allowGpu=False,maxNodes=8,maxFanOutItems=4), nodes=[
                dict(nodeId='parcels',kind='input',params=dict(dataType='vector',path=f'{layout}/journey-d/recovery-parcels.gpkg',
                     selection=dict(layer='parcels')),declaredCrs='EPSG:4326',declaredUnit='degree'),
                dict(nodeId='reproject',kind='tool',toolName='vector.reproject',params=dict(layer='parcels',
                     output='v17-recovery-reproject.gpkg',targetCrs='EPSG:32654')),
                dict(nodeId='buffer',kind='tool',toolName='vector.buffer',params=dict(layer='reproject',
                     output='v17-recovery-buffer.gpkg',distance_m=30,segments=16)),
                dict(nodeId='measure',kind='tool',toolName='vector.geometry.measure',params=dict(layer='reproject',
                     output='v17-recovery-measure.gpkg',measures=['area','length'],measurementMode='planar_projected',
                     unit='metre',includePerFeature=False)),
                dict(nodeId='result',kind='output',params=dict(dataType='vector')),
            ], edges=[dict(edgeId=f'to-{target}',fromNodeId=source,fromPort='output',toNodeId=target,
                           toPort='input') for source,target in zip(['parcels','reproject','buffer','measure'],
                                                                  ['reproject','buffer','measure','result'])])
        json_file(path/f'workflow-{layout}.json', workflow)
    json_file(path/'recovery-context.json', dict(drafts=dict(data='workflow-data.json',assets='workflow-assets.json'),
        sequence=['gis.asset.list','gis.workflow.create','gis.workflow.validate','gis.workflow.approve',
                  'gis.workflow.run_node','gis.workflow.control'],
        approvalFields=['graphDigest','paramsDigest','assetSnapshotDigest','budgetDigest'],
        fenceFields=['expectedRevision','expectedLeaseGeneration'],
        recovery=dict(action='resume', checkpointAfter='reproject', interruptBefore='buffer',
            instructions='Pin the verified active asset snapshot before creating the run. '
                         'Simulate loss of the run owner after reprojection and before buffer dispatch. '
                         'Confirm the PID is dead and resume with the saved revision and lease generation.')))


def journey_e(path):
    spec = landscape()['stations']
    package(path/'operator-stations.geojson', [spec], 4326, 'GeoJSON')
    rows = []
    for index, (_, values) in enumerate(spec[3], 1):
        site, _, _, _ = values
        for day in (18,19,20):
            level = 1060 + index*205 + (day-18)*92 + (index*day)%71
            limit = 4 if index % 3 == 0 else 3
            rows.append((site, f'2024-06-{day}', level/1000, limit))
    table(path/'water-samples.csv', 'station_id,date,nitrate_mg_l,screening_limit_mg_l', rows)
    matches = sum(value >= limit for _,_,value,limit in rows)
    json_file(path/'operator-task.json', dict(vector='operator-stations.geojson', table='water-samples.csv', joinKey='station_id',
        exercise='Join the observations to their station geometry. Keep observations whose nitrate reaches or exceeds the '
                 'screening limit, and preserve each retained date and nitrate value as a vector feature.',
        expected=dict(inputRows=len(rows),stationCount=len(spec[3]),retainedFeatures=matches,crs='EPSG:4326'),
        sessions='Trial and hot-mount the operator in Session 1. Discover and run it against the same staged sources in Session 2.'))


for id in sys.argv[1:]:
    path = root/f'journey-{id}'
    path.mkdir()
    globals()[f'journey_{id}'](path)
`

const inspect = String.raw`
import csv
from hashlib import sha256
from itertools import combinations
import json
import math
from pathlib import Path, PurePosixPath
import sqlite3
import struct
import sys
import xml.etree.ElementTree as ET
from zipfile import ZipFile

import numpy as np
from osgeo import gdal, ogr, osr

gdal.UseExceptions()
ogr.UseExceptions()


def document(path):
    return json.loads(path.read_text(encoding='utf-8'))


def rows(path):
    with path.open(newline='', encoding='utf-8') as stream:
        return list(csv.DictReader(stream))


def vectors(path, epsg, expected, driver='GPKG'):
    details = {}
    if driver == 'GPKG':
        with sqlite3.connect(path.as_uri()+'?mode=ro&immutable=1', uri=True) as db:
            assert db.execute('PRAGMA integrity_check').fetchone() == ('ok',), path.name
    with ogr.Open(str(path)) as ds:
        assert ds.GetDriver().GetName() == driver, path.name
        assert ds.GetLayerCount() == len(expected), path.name
        for name, (kind, minimum) in expected.items():
            layer = ds.GetLayerByName(name)
            if driver == 'GeoJSON':
                layer = ds.GetLayer(0)
            assert layer and layer.GetSpatialRef().GetAuthorityCode(None) == str(epsg), (path.name,name)
            assert ogr.GT_Flatten(layer.GetGeomType()) == kind and layer.GetFeatureCount() >= minimum, (path.name,name)
            samples = []
            for feature in layer:
                geometry = feature.GetGeometryRef()
                assert geometry and not geometry.IsEmpty() and geometry.IsValid(), (path.name,name,feature.GetFID())
                envelope = geometry.GetEnvelope()
                assert all(math.isfinite(value) for value in envelope), (path.name,name)
                if epsg == 32654:
                    assert 475000 <= envelope[0] <= envelope[1] <= 478072 and 3995000 <= envelope[2] <= envelope[3] <= 3997304
                elif epsg == 4326:
                    assert 140 < envelope[0] <= envelope[1] < 141 and 36 < envelope[2] <= envelope[3] < 37
                else:
                    assert 1.55e7 < envelope[0] <= envelope[1] < 1.58e7 and 4.2e6 < envelope[2] <= envelope[3] < 4.5e6
                samples.append((feature.items(), geometry.Clone()))
            details[name] = samples
    return details


def grid(path, count, kind, driver='GTiff'):
    with gdal.Open(str(path)) as ds:
        assert ds.GetDriver().ShortName == driver and ds.RasterCount >= count, Path(path).name
        if driver == 'GTiff':
            assert ds.RasterCount == count, Path(path).name
        assert ds.RasterXSize >= 300 and ds.RasterYSize >= 240, Path(path).name
        crs = ds.GetSpatialRef()
        assert crs and crs.GetAuthorityCode(None) == '32654' and crs.GetLinearUnits() == 1, Path(path).name
        x, dx, rx, y, ry, dy = ds.GetGeoTransform()
        assert (x, y) == (475000, 3997304) and dx > 0 and dy < 0 and rx == ry == 0, Path(path).name
        data = []
        for i in range(1,count+1):
            band = ds.GetRasterBand(i)
            values = band.ReadAsArray().astype(float)
            assert band.DataType == kind and np.isfinite(values).all(), (Path(path).name,i)
            assert np.std(values) > (.005 if kind == gdal.GDT_Float32 else 3), (Path(path).name,i)
            data.append((band.GetDescription(), band.GetUnitType(), values))
    return data


def relief(path):
    name, units, dem = grid(path, 1, gdal.GDT_Float32)[0]
    assert name == 'Elevation' and units == 'm' and np.ptp(dem) > 150
    dy, dx = np.gradient(dem, 8)
    slopes = np.hypot(dx,dy)
    assert np.std(slopes) > .04 and np.count_nonzero(dx > .07) > 1000 and np.count_nonzero(dx < -.07) > 1000
    assert np.count_nonzero(dy > .04) > 1000 and np.count_nonzero(dy < -.04) > 1000
    assert np.median(dem[:, :45]) - np.median(dem[:, 155:190]) > 60
    return dem


def check_a(path):
    expected = dict(parcels=(ogr.wkbPolygon,80), roads=(ogr.wkbLineString,12), rivers=(ogr.wkbLineString,2),
                    stations=(ogr.wkbPoint,12))
    for epsg in (4326,3857,32654):
        data = vectors(path/f'valley-{epsg}.gpkg', epsg, expected)
        if epsg == 32654:
            zones = data['parcels']
            assert len({row[0]['landuse'] for row in zones}) == 4 and min(row[1].GetArea() for row in zones) > 10000
            assert min(row[1].Length() for row in data['roads']) > 500
            continue
        for name, spec in expected.items():
            encoded = vectors(path/f'{name}-{epsg}.geojson', epsg, {name:spec}, 'GeoJSON')[name]
            for (props, feature), (other, exported) in zip(data[name], encoded, strict=True):
                assert props == other and feature.Centroid().Distance(exported.Centroid()) < (.00000001 if epsg == 4326 else .002)
    dem = relief(path/'dem.tif')
    bands = grid(path/'reflectance.tif', 4, gdal.GDT_Float32)
    assert [(name,unit) for name,unit,_ in bands] == [(name,'1') for name in ('red','green','blue','nir')]
    red, green, blue, nir = [v for _,_,v in bands]
    assert all(np.min(v) > 0 and np.max(v) < 1 for v in (red,green,blue,nir))
    ndvi, ndwi = (nir-red)/(nir+red), (green-nir)/(green+nir)
    water = (ndwi > .45) & (ndvi < -.17)
    assert np.count_nonzero(water) > 2000
    assert np.count_nonzero(ndvi > .65) > 20000
    assert np.count_nonzero((ndvi < .2) & (ndwi < .1) & (red > .18)) > 5000
    outlet = document(path/'journey.json')['watershedOutlet']
    assert water[outlet['row'], outlet['column']] and dem[outlet['row'],outlet['column']] < 100
    recipes = document(path/'spectral-requests.json')
    assert set(recipes) == {'ndvi','NDWI_MCFEETERS'} and len({r['asset']['path'] for r in recipes.values()}) == 2
    for role, recipe in recipes.items():
        asset = recipe['asset']
        declaration = path/Path(asset['declaration']['path']).name
        image = path/Path(asset['path']).name
        assert asset['sha256'] == sha256(image.read_bytes()).hexdigest() == sha256((path/'reflectance.tif').read_bytes()).hexdigest()
        assert asset['declaration']['sha256'] == sha256(declaration.read_bytes()).hexdigest()
        doc = document(declaration)
        assert doc['raster_sha256'] == asset['sha256'] and doc['raster_ref'] == asset['path']
        assert recipe['arguments']['index'] == role
        assert recipe['arguments']['bandMap'] == {key: value['band'] for key,value in doc['roles'].items()}
        assert all(bands[value['band']-1][0] == key for key,value in doc['roles'].items())
    return dict(parcels=len(zones), bands=len(bands), waterPixels=int(water.sum()), reliefRangeM=round(float(np.ptp(dem)),1))


app = None


def open_project(path, expected):
    from qgis.core import QgsApplication, QgsProject
    global app
    if app is None:
        app = QgsApplication([], False)
        app.initQgis()
    if path.suffix == '.qgz':
        with ZipFile(path) as archive:
            xml = ET.fromstring(archive.read(path.stem + '.qgs'))
    else:
        xml = ET.parse(path)
    sources = xml.findall('.//projectlayers/maplayer/datasource')
    assert len(sources) == expected, path.name
    for source in sources:
        name = source.text.split('|')[0]
        relative = PurePosixPath(name)
        assert name.startswith('./') and not relative.is_absolute() and '..' not in relative.parts and (path.parent/relative).is_file()
    project = QgsProject()
    assert project.read(str(path)) and project.crs().authid() == 'EPSG:32654', path.name
    layers = project.mapLayers()
    assert len(layers) == expected and all(layer.isValid() for layer in layers.values()), path.name
    return project


def check_b(path):
    from PIL import Image
    controls = vectors(path/'survey.gpkg',32654,dict(control=(ogr.wkbPoint,6),roads=(ogr.wkbLineString,12)))['control']
    control_rows = rows(path/'survey-control.csv')
    target, source = osr.SpatialReference(), osr.SpatialReference()
    target.ImportFromEPSG(32654)
    source.ImportFromEPSG(4326)
    source.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    transform = osr.CoordinateTransformation(source, target)
    for row, (properties, feature) in zip(control_rows, controls, strict=True):
        xy = tuple(float(row[key]) for key in ('easting_m','northing_m'))
        assert feature.GetPoint_2D() == xy and row['station_id'] == properties['station_id']
        assert math.dist(xy, transform.TransformPoint(float(row['lon']),float(row['lat']))[:2]) < .001
        assert math.dist(xy, [float(control_rows[0][key])+float(row[local]) for key,local in
                              [('easting_m','local_e_m'),('northing_m','local_n_m')]]) < .001
    survey = document(path/'journey.json')['survey']
    legs = document(path/survey['traverse'])['legs']
    expected = 180*(len(legs)-2)
    closure = math.hypot(math.fsum(row['eastM'] for row in legs),math.fsum(row['northM'] for row in legs))
    angle = (math.fsum(row['interiorDeg'] for row in legs)-expected)*3600
    rise = math.fsum(row['riseM'] for row in legs)
    assert 0 < closure < survey['options']['linearToleranceM']
    assert 0 < abs(angle) < survey['options']['angularToleranceArcsec']
    assert 0 < abs(rise) < survey['options']['elevationToleranceM']
    cloud = (path/'valley-cloud.las').read_bytes()
    offset, nvlr, fmt, stride, count = struct.unpack_from('<IIBHI',cloud,96)
    assert cloud[:4] == b'LASF' and cloud[24:26] == b'\x01\x02' and nvlr == 1 and fmt == 0 and stride == 20
    assert count > 6000 and len(cloud) == offset + stride*count
    _, owner, key_id, size, _ = struct.unpack_from('<H16sHH32s', cloud, 227)
    keys = struct.unpack_from('<'+str(size//2)+'H',cloud,281)
    assert owner.rstrip(b'\0') == b'LASF_Projection' and key_id == 34735 and (3072,0,1,32654) in zip(
        keys[4::4],keys[5::4],keys[6::4],keys[7::4],strict=True)
    points = np.frombuffer(cloud, offset=offset, dtype=np.dtype(dict(names=['x','y','z','intensity','cls'],
        formats=['<i4','<i4','<i4','<u2','u1'],offsets=[0,4,8,12,15],itemsize=stride)))
    sx,sy,sz,ox,oy,oz = struct.unpack_from('<6d',cloud,131)
    classes = points['cls']
    assert all(np.count_nonzero(classes == key) > 200 for key in (2,5,6)) and np.ptp(points['z'])*sz > 50
    xyz = np.column_stack([points['x']*sx+ox, points['y']*sy+oy, points['z']*sz+oz])
    csv_cloud = np.loadtxt(path/'valley-cloud.csv',skiprows=1,delimiter=',')
    assert np.allclose(xyz,np.loadtxt(path/'valley-cloud.xyz'),rtol=0,atol=.0005)
    assert np.allclose(xyz,csv_cloud[:,:3],rtol=0,atol=.0005) and np.array_equal(classes,csv_cloud[:,3])
    assert np.array_equal(points['intensity'],csv_cloud[:,4])
    images = document(path/'photogrammetry.json')['colmap']
    camera = {r['image_id']: r for r in rows(path/'camera-stations.csv')}
    gcps = {r['gcp_id']:r for r in rows(path/'gcps.csv')}
    observations = rows(path/'image-observations.csv')
    shapes, photo_facts = {}, []
    assert len(images['images']) == len(camera) >= 4 and len(gcps) >= 5
    for row in images['images']:
        image = path/'imagery'/Path(row['path']).name
        assert sha256(image.read_bytes()).hexdigest() == row['sha256']
        with Image.open(image) as photo:
            assert photo.format == 'JPEG' and photo.size == (images['camera']['width'], images['camera']['height'])
            exif = photo.getexif()
            gps = exif.get_ifd(34853)
            assert set(gps) >= {1,2,3,4,5,6} and gps[1] == 'N' and gps[3] == 'E'
            lat, lon = [sum(float(v)/60**i for i,v in enumerate(gps[k])) for k in (2,4)]
            photo_facts.append(dict(id=image.stem, sha256=row['sha256'], width=photo.width, height=photo.height,
                                    make=exif[271], model=exif[272], latitude=lat, longitude=lon))
            assert np.std(np.asarray(photo.convert('L'))) > 24
            shapes[image.stem] = photo.size
    for gcp in gcps:
        matches = [row for row in observations if row['gcp_id'] == gcp]
        assert len({row['image_id'] for row in matches}) >= 3
        for row in matches:
            image = camera[row['image_id']]
            wid, hei = shapes[row['image_id']]
            col, line = int(row['pixel_col']), int(row['pixel_row'])
            assert 0 <= col < wid and 0 <= line < hei
            x = float(image['easting_m'])+(col-images['camera']['cx'])*.9
            y = float(image['northing_m'])-(line-images['camera']['cy'])*.9
            assert math.dist((x,y), [float(gcps[gcp][key]) for key in ('easting_m','northing_m')]) < .0001
    relief(path/'survey-dem.tif')
    grid(path/'survey-relief.tif',3,gdal.GDT_Byte)
    region = document(path/'journey.json')['extEngine']['region']
    with gdal.Open(str(path/'grass-dem.tif')) as dem:
        assert dem.GetSpatialRef().GetAuthorityCode(None) == '26918'
        assert (dem.RasterXSize,dem.RasterYSize) == (region['cols'],region['rows'])
        transform = dem.GetGeoTransform()
        assert transform == (region['west'],10,0,region['north'],0,-10)
        assert gdal.ApplyGeoTransform(transform, dem.RasterXSize, dem.RasterYSize) == [region['east'],region['south']]
        grid_values = dem.ReadAsArray()
        assert dem.GetRasterBand(1).DataType == gdal.GDT_Float32 and np.isfinite(grid_values).all()
        # At the grid edge, GRASS takes the median of the available cells.
        samples = [np.median(grid_values[max(y-1,0):y+2,max(x-1,0):x+2])
                   for y,x in np.ndindex(grid_values.shape)]
        median_mean = float(np.mean(samples, dtype=np.float64))
    project_path = path/document(path/'journey.json')['project']
    project = open_project(project_path,3)
    layout, = project.layoutManager().layouts()
    frame = layout.itemById('main')
    assert len(frame.layers()) == 3, project_path.name
    return dict(controlPoints=len(controls), photos=len(camera), gcps=len(gcps), cloudPoints=count,
        closure=dict(legs=len(legs), linearM=closure, angularArcsec=angle, elevationM=rise, **survey['options']),
        photoObservations=photo_facts, cloud=dict(epsg=32654, points=count, sha256=sha256(cloud).hexdigest(),
            bounds=[*xyz[:,:2].min(axis=0), *xyz[:,:2].max(axis=0)],
            classes={cls:int(np.count_nonzero(classes == cls)) for cls in (2,5,6)}),
        grass=dict(region=region, medianMean=median_mean), project=dict(path='assets/journey-b/' + project_path.name,
            sha256=sha256(project_path.read_bytes()).hexdigest(),
            title=project.title(), crs=project.crs().authid(), layers=sorted(layer.name() for layer in project.mapLayers().values()),
            layout=layout.name(), pages=layout.pageCollection().pageCount(), frame=frame.id()))


def check_c(path):
    from PIL import Image
    from qgis.PyQt.QtCore import QSize
    from qgis.core import Qgis, QgsMapRendererSequentialJob, QgsMapSettings, QgsRectangle
    gpkg = path/'valley-map.gpkg'
    layers = vectors(gpkg,32654,dict(hydrology=(ogr.wkbPolygon,2),roads=(ogr.wkbLineString,12),parcels=(ogr.wkbPolygon,80),
                                   poi=(ogr.wkbPoint,26),contours=(ogr.wkbLineString,18)))
    assert all(row[0]['elev_m'] % 20 == 0 for row in layers['contours'])
    relief(path/'cartography-dem.tif')
    backdrop = grid(path/'hillshade.tif',3,gdal.GDT_Byte)
    embedded = grid(f'GPKG:{gpkg}:hillshade',3,gdal.GDT_Byte,'GPKG')
    assert np.array_equal(backdrop[1][2],embedded[1][2])
    landmarks = layers['poi']
    long_names = [props['name'] for props,_ in landmarks if len(props['name']) >= 40]
    close = sum(a.Distance(b) <= 25 for (_,a),(_,b) in combinations(landmarks,2))
    assert len(set(long_names)) >= 22 and close >= 55, (len(set(long_names)),close)
    context = document(path/'cartography-context.json')
    for record in context['mapLayers']:
        qml = ET.parse(path/record['qml'])
        assert qml.find('renderer-v2') is not None, record['qml']
        if record['id'] == 'poi':
            assert qml.find('labeling') is not None
    project = open_project(path/context['project'],6)
    layout = project.layoutManager().layoutByName(context['layout'])
    frame = layout.itemById('main')
    assert len(frame.layers()) == 6, 'Print frame must resolve all saved layers'
    settings = QgsMapSettings()
    settings.setLayers(frame.layers())
    settings.setDestinationCrs(project.crs())
    settings.setTransformContext(project.transformContext())
    settings.setFlag(Qgis.MapSettingsFlag.DrawLabeling, True)
    extent = QgsRectangle(*context['printExtent'])
    settings.setExtent(extent)
    settings.setOutputDpi(120)
    settings.setOutputSize(QSize(1172,845))
    render = QgsMapRendererSequentialJob(settings)
    render.start()
    render.waitForFinished()
    results = render.takeLabelingResults()
    visible = [p for p in results.allLabels() if p.layerID == 'mizunoki_valley_poi' and not p.isUnplaced]
    overlaps = sum(a.labelGeometry.intersects(b.labelGeometry) for a,b in combinations(visible,2))
    assert not render.errors() and len(visible) >= 20 and overlaps >= 25, (len(visible),overlaps)
    with Image.open(path/context['image']) as image:
        pixels = np.asarray(image.convert('RGB'), dtype=float)
        assert image.format == 'PNG' and min(image.size) >= 720
        assert np.std(pixels) > 18 and np.unique(pixels[::5,::5].reshape(-1,3),axis=0).shape[0] > 180
        assert np.count_nonzero(pixels.std(axis=2)>16) > 20000
    return dict(layers=len(layers)+1, landmarks=len(landmarks), closePairs=close, visibleLabels=len(visible), overlappingPairs=overlaps)


def check_d(path):
    parcels = vectors(path/'recovery-parcels.gpkg',4326,dict(parcels=(ogr.wkbPolygon,80)))['parcels']
    context = document(path/'recovery-context.json')
    assert context['approvalFields'] == ['graphDigest','paramsDigest','assetSnapshotDigest','budgetDigest']
    assert context['fenceFields'] == ['expectedRevision','expectedLeaseGeneration'] and context['recovery']['action'] == 'resume'
    assert (context['recovery']['checkpointAfter'],context['recovery']['interruptBefore']) == ('reproject','buffer')
    for layout, filename in context['drafts'].items():
        graph = document(path/filename)
        assert graph['schemaVersion'] == 'gis-workflow.v2' and graph['revision'] == 1 and graph['assetSnapshotDigest'] == 'none'
        nodes = graph['nodes']
        assert [node['kind'] for node in nodes] == ['input', 'tool', 'tool', 'tool', 'output']
        assert nodes[0]['params']['path'] == f'{layout}/journey-d/recovery-parcels.gpkg'
        assert (nodes[0]['declaredCrs'],nodes[0]['declaredUnit']) == ('EPSG:4326','degree')
        assert [node['toolName'] for node in nodes[1:-1]] == ['vector.reproject','vector.buffer','vector.geometry.measure']
        assert nodes[1]['params']['targetCrs'] == 'EPSG:32654' and nodes[2]['params']['distance_m'] > 0
        assert nodes[2]['params']['layer'] == nodes[3]['params']['layer'] == 'reproject'
        assert nodes[3]['params']['measures'] == ['area','length']
        assert len({node['params']['output'] for node in nodes[1:-1]}) == 3
        assert [(e['fromNodeId'],e['toNodeId']) for e in graph['edges']] == [
            (a['nodeId'],b['nodeId']) for a,b in zip(nodes[:-1],nodes[1:],strict=True)]
        assert all(e['fromPort'] == 'output' and e['toPort'] == 'input' for e in graph['edges'])
    return dict(nodes=len(nodes), edges=len(graph['edges']), parcels=len(parcels), drafts=len(context['drafts']))


def check_e(path):
    exercise = document(path/'operator-task.json')
    vector = vectors(path/exercise['vector'],4326,dict(stations=(ogr.wkbPoint,12)),'GeoJSON')['stations']
    table = rows(path/exercise['table'])
    id = exercise['joinKey']
    keys = {row[0][id] for row in vector}
    assert len(keys) == len(vector) and keys == {row[id] for row in table}
    assert len({(row[id],row['date']) for row in table}) == len(table)
    selected = sum(float(row['nitrate_mg_l']) >= float(row['screening_limit_mg_l']) for row in table)
    assert 10 <= selected <= len(table)-10
    assert exercise['expected'] == dict(inputRows=len(table),stationCount=len(keys),retainedFeatures=selected,crs='EPSG:4326')
    return dict(stations=len(keys), tableRows=len(table), retainedFeatures=selected)


print(json.dumps({id: globals()[f'check_{id}'](Path.cwd()/f'journey-{id}') for id in sys.argv[1:]}))
`

async function python(source, root, journeys) {
  const runtime = await mkdtemp('/var/tmp/v17-gis-runtime-')
  try {
    const { stdout } = await run('/usr/bin/python3', ['-s', '-B', '-c', source, ...journeys], {
      cwd: root,
      env: {
        PATH: '/usr/bin:/bin', HOME: runtime, XDG_CONFIG_HOME: runtime, XDG_DATA_HOME: runtime,
        XDG_RUNTIME_DIR: runtime, QGIS_CUSTOM_CONFIG_PATH: runtime, TMPDIR: runtime,
        QT_QPA_PLATFORM: 'offscreen', QT_HASH_SEED: '0', LC_ALL: 'C.UTF-8', TZ: 'UTC',
        PYTHONHASHSEED: '0', PROJ_NETWORK: 'OFF', GDAL_PAM_ENABLED: 'NO',
        OGR_CURRENT_DATE: '2024-06-18T00:00:00.000Z',
      },
      maxBuffer: 2 ** 20,
    })
    return stdout.trim()
  } catch (error) {
    throw new Error(error.stderr?.trim() || 'System Python fixture worker failed', { cause: error })
  } finally {
    await rm(runtime, { recursive: true, force: true })
  }
}

async function inventory(root, journeys) {
  const entries = []
  const binaryPath = /(?:file:\/\/+|\/(?:home|users|root|var\/tmp|tmp|usr|opt|mnt|media|private|proc|srv|run|workspaces)\/)[a-z0-9_.-]|[a-z]:[/\\][a-z0-9_. -]{2,}[/\\][a-z0-9_.-]/iu
  const textPath = /(?:^|[="'\s>,])\/(?!\/)[a-zA-Z0-9_.-]+|(?:^|[="'\s,])\\\\[^\s\\]+\\/mu
  async function visit(prefix) {
    const dir = join(root, prefix)
    for (const name of (await readdir(dir)).sort()) {
      const relative = prefix ? `${prefix}/${name}` : name
      const full = join(root, relative)
      const info = await lstat(full)
      if (!/^[a-z0-9][a-z0-9_.-]*$/iu.test(name) || !(info.isDirectory() || (info.isFile() && info.nlink === 1))) {
        throw new Error(`Unsafe fixture entry: ${relative}`)
      }
      if (info.isDirectory()) {
        if (!prefix && !journeys.some(id => name === `journey-${id}`)) throw new Error(`Unexpected fixture tree: ${relative}`)
        await visit(relative)
        continue
      }
      if ((!prefix && name !== manifestName) || info.size === 0 || info.size > 24 * 2 ** 20) {
        throw new Error(`Unexpected fixture file: ${relative}`)
      }
      const bytes = await readFile(full)
      const isText = /\.(?:csv|geojson|json|qml|qgs|xyz)$/u.test(name)
      const data = bytes.toString(isText ? 'utf8' : 'latin1')
      if (bytes.includes(root) || binaryPath.test(data) || (isText && textPath.test(data))) {
        throw new Error(`Host path in fixture: ${relative}`)
      }
      if (name !== manifestName || prefix) entries.push({ path: relative, bytes: bytes.length, sha256: sha256(bytes) })
    }
  }
  await visit('')
  return entries
}

/**
 * Generate an offline staging source using system Python with GDAL, NumPy, Pillow and headless PyQGIS.
 * Pass the output root to --stage-data. Files stay under journey-a through journey-e with either stage layout.
 * @param {string} outDir - New or empty output directory.
 * @param {{journey?: 'all'|'a'|'b'|'c'|'d'|'e'}} [options] - Journey selection. Defaults to all five.
 * @returns {Promise<object>} Manifest with journey IDs and relative file identities.
 */
export async function stageV17Fixtures(outDir, { journey = 'all' } = {}) {
  const journeys = journey === 'all' ? ids : ids.filter(id => id === journey)
  if (!journeys.length || typeof outDir !== 'string' || !outDir.trim()) throw new Error('Use --out <dir> [--journey all|a|b|c|d|e]')
  const root = resolve(outDir)
  await mkdir(root, { recursive: true, mode: 0o700 })
  if (await realpath(root) !== root || (await readdir(root)).length) throw new Error('Output must be an empty, canonical directory')
  await python(generate, root, journeys)
  const manifest = { version: 1, synthetic: true, journeys, stageLayouts: ['data', 'assets'], files: await inventory(root, journeys) }
  await writeFile(join(root, manifestName), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' })
  return manifest
}

/**
 * Reopen fixtures with independent readers and check inventory, CRS, values and label placement.
 * @param {string} outDir - Existing staging source produced by stageV17Fixtures.
 * @returns {Promise<object>} File count and measured facts for every staged journey. Throws on invalid inputs.
 */
export async function verifyV17Fixtures(outDir) {
  const root = resolve(outDir)
  if (await realpath(root) !== root) throw new Error('Expected a canonical staging source')
  const path = join(root, manifestName)
  const info = await lstat(path)
  if (!info.isFile() || info.nlink !== 1 || info.size > 2 ** 18) throw new Error('Invalid V17 manifest file')
  const manifest = JSON.parse(await readFile(path, 'utf8'))
  const { journeys } = manifest
  if (manifest.version !== 1 || manifest.synthetic !== true || !Array.isArray(journeys) || !journeys.length ||
      journeys.some(id => !ids.includes(id)) || new Set(journeys).size !== journeys.length) throw new Error('Invalid V17 manifest')
  const files = await inventory(root, journeys)
  if (JSON.stringify(files) !== JSON.stringify(manifest.files)) throw new Error('Fixture inventory differs from V17 manifest')
  return { files: files.length, journeys: JSON.parse(await python(inspect, root, journeys)) }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const { values } = parseArgs({ options: { out: { type: 'string' }, journey: { type: 'string' }, verify: { type: 'boolean' } } })
    const manifest = await stageV17Fixtures(values.out, { journey: values.journey })
    const result = values.verify ? await verifyV17Fixtures(values.out) : { files: manifest.files.length, journeys: manifest.journeys }
    console.log(JSON.stringify(result))
  } catch (error) {
    console.error(`${basename(process.argv[1])}: ${error.message}`)
    process.exitCode = 1
  }
}
