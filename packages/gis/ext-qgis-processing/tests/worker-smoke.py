"""Exercise recipe dispatch against headless QGIS with generated spatial data."""
import hashlib
import importlib.util
import json
from pathlib import Path
import shutil
from struct import pack
import sys
from tempfile import TemporaryDirectory

from osgeo import gdal, ogr, osr
from qgis.core import Qgis


def create_vector(path, srs):
    fixtures = {
        'polygons': (ogr.wkbPolygon, [
            'POLYGON ((10 10, 60 10, 60 60, 10 60, 10 10))',
            'POLYGON ((70 70, 110 70, 110 110, 70 110, 70 70))',
        ]),
        'zones': (ogr.wkbPolygon, ['POLYGON ((30 30, 85 30, 85 85, 30 85, 30 30))']),
        'points': (ogr.wkbPoint, ['POINT (20 20)', 'POINT (90 30)', 'POINT (80 90)', 'POINT (30 80)']),
        'lines': (ogr.wkbLineString, ['LINESTRING (20 20, 60 50, 80 100)']),
    }
    with gdal.GetDriverByName('GPKG').Create(str(path), 0, 0, 0, gdal.GDT_Unknown) as dataset:
        for name, (kind, geometries) in fixtures.items():
            layer = dataset.CreateLayer(name, srs, kind)
            layer.CreateField(ogr.FieldDefn('kind', ogr.OFTInteger))
            for number, wkt in enumerate(geometries, 1):
                feature = ogr.Feature(layer.GetLayerDefn())
                feature.SetField('kind', number)
                feature.SetGeometry(ogr.CreateGeometryFromWkt(wkt))
                assert layer.CreateFeature(feature) == ogr.OGRERR_NONE


def create_raster(path, srs):
    with gdal.GetDriverByName('GTiff').Create(str(path), 12, 12, 1, gdal.GDT_Int16) as dataset:
        dataset.SetGeoTransform((0, 10, 0, 120, 0, -10))
        dataset.SetSpatialRef(srs)
        band = dataset.GetRasterBand(1)
        values = [3 * x + 4 * y for y in range(12) for x in range(12)]
        values[65] = -9999
        band.SetNoDataValue(-9999)
        band.WriteRaster(0, 0, 12, 12, pack('=144h', *values))


def run_cases(worker, executable, deployment, root):
    raw = (deployment / 'recipes.json').read_bytes()
    core = json.loads(raw)
    builtin = hashlib.sha256(raw).hexdigest()
    extended = (deployment / 'processing-recipes.json').read_bytes()
    recipes = {**core, **json.loads(extended)}
    extended_digest = hashlib.sha256(extended).hexdigest()
    srs = osr.SpatialReference()
    srs.ImportFromEPSG(3857)
    staged = root / 'input'
    output = root / 'output'
    staged.mkdir()
    output.mkdir()
    create_vector(staged / 'source.gpkg', srs)
    create_vector(staged / 'overlay.gpkg', srs)
    create_raster(staged / 'source.tif', srs)

    cases = {
        'native:centroids': ({}, 2),
        'native:difference': ({}, 2),
        'native:union': ({}, None),
        'native:joinattributesbylocation': ({'PREDICATE': 0}, 2),
        'native:extractbyexpression': ({'EXPRESSION': '"kind" = 1'}, 1),
        'native:voronoipolygons': ({}, 4),
        'gdal:cliprasterbyextent': ({'PROJWIN': '10,90,20,100'}, (8, 8)),
        'gdal:cliprasterbymasklayer': ({}, None),
        'gdal:warpreproject': ({'TARGET_CRS': 'EPSG:4326'}, None),
        'gdal:translate': ({}, (12, 12)),
        'gdal:fillnodata': ({}, (12, 12)),
        'gdal:polygonize': ({}, None),
        'gdal:rasterize': ({'WIDTH': 24, 'HEIGHT': 20}, (24, 20)),
        'native:zonalstatisticsfb': ({}, 1),
        'native:rastersampling': ({}, 4),
        'gdal:slope': ({}, (12, 12)),
        'gdal:hillshade': ({'COMPUTE_EDGES': True}, (12, 12)),
        'gdal:triterrainruggednessindex': ({}, (12, 12)),
        'gdal:tpitopographicpositionindex': ({}, (12, 12)),
        'gdal:contour': ({'INTERVAL': 10}, None),
        'native:offsetline': ({}, 1),
        'native:creategrid': ({'HSPACING': 50, 'VSPACING': 50}, 4),
        'qgis:heatmapkerneldensityestimation': ({'RADIUS': 30}, None),
        'native:randompointsinpolygons': ({'POINTS_NUMBER': 2}, 4),
    }
    for algorithm, (parameters, expected) in cases.items():
        spec = recipes[algorithm]
        snapshot = builtin if algorithm in core else extended_digest
        args = {'algorithmId': algorithm, 'input': f"source.{spec['input']}", 'output': f"result.{spec['output']}",
                'assetSnapshotDigest': snapshot, 'parameters': parameters}
        if spec['input'] == 'gpkg':
            args['layer'] = {'native:offsetline': 'lines', 'native:voronoipolygons': 'points',
                             'qgis:heatmapkerneldensityestimation': 'points'}.get(algorithm, 'polygons')
        if 'overlay' in spec:
            args.update(overlay='overlay.gpkg', overlayLayer='points' if algorithm == 'native:rastersampling' else 'zones')
        job = {'args': args, 'version': Qgis.QGIS_VERSION, 'assetSnapshotDigest': snapshot, 'builtinDigest': builtin,
               'recipeSha256': snapshot, 'callId': algorithm, 'sessionId': 'qgis-smoke',
               'executable': str(executable), 'executableSha256': hashlib.sha256(executable.read_bytes()).hexdigest(),
               'parameters': {key: parameters.get(key, rule.get('default')) for key, rule in spec['parameters'].items()}}
        try:
            spec, validated = worker.validate_recipe(job, staged, deployment)
            receipt = worker.run(job, worker.approved_executable(job), spec, validated, staged=staged, output=output)
        except worker.Refusal as error:
            raise AssertionError(f'{algorithm}: {error.code}: {error}') from error

        metadata = receipt['output']
        artifact = output / args['output']
        assert receipt['qc']['status'] == 'PASS' and list(output.iterdir()) == [artifact], receipt
        assert 0 < metadata['sizeBytes'] == artifact.stat().st_size, receipt
        assert metadata['sha256'] == hashlib.sha256(artifact.read_bytes()).hexdigest(), receipt
        driver = 'GTiff' if spec['output'] == 'tif' else 'GPKG'
        actual_crs = osr.SpatialReference()
        actual_crs.ImportFromEPSG(4326 if algorithm == 'gdal:warpreproject' else 3857)
        actual_crs.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
        with gdal.OpenEx(str(artifact), allowed_drivers=[driver]) as dataset:
            if driver == 'GTiff':
                size = dataset.RasterXSize, dataset.RasterYSize
                assert metadata['bandCount'] == dataset.RasterCount == 1, receipt
                assert (metadata['width'], metadata['height']) == size, receipt
                assert expected is None or size == expected, receipt
                assert dataset.GetRasterBand(1).Checksum() != 0, receipt
                if algorithm == 'gdal:fillnodata':
                    band = dataset.GetRasterBand(1)
                    assert band.ReadAsArray(5, 5, 1, 1).item() != band.GetNoDataValue(), receipt
                assert dataset.GetSpatialRef().IsSame(actual_crs), receipt
            else:
                layer = dataset.GetLayerByName(metadata['layer'])
                assert dataset.GetLayerCount() == 1 and layer.GetSpatialRef().IsSame(actual_crs), receipt
                assert layer.GetFeatureCount() == metadata['featureCount'] > 0, receipt
                assert expected is None or metadata['featureCount'] == expected, receipt
                assert all(feature.GetGeometryRef().IsValid() for feature in layer), receipt
        artifact.unlink()
    return list(cases)


if __name__ == '__main__':
    gdal.UseExceptions()
    backend, executable, extended_catalog = map(Path, sys.argv[1:])
    module = importlib.util.spec_from_file_location('qgis_worker', backend)
    worker = importlib.util.module_from_spec(module)
    module.loader.exec_module(worker)
    with TemporaryDirectory(dir=Path.cwd()) as folder:
        root = Path(folder)
        deployment = root / 'app'
        deployment.mkdir()
        shutil.copyfile(backend.with_name('recipes.json'), deployment / 'recipes.json')
        shutil.copyfile(extended_catalog, deployment / 'processing-recipes.json')
        print(json.dumps(run_cases(worker, executable, deployment, root)))
