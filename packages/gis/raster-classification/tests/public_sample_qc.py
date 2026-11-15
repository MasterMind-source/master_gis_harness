"""Run classification on the GDAL project sample and compare an independent oracle."""
import argparse
import hashlib
import json
from pathlib import Path
import subprocess

import numpy as np
from osgeo import gdal


def components(values, connectivity):
    height, width = values.shape
    seen = set()
    count = 0
    for row in range(height):
        for col in range(width):
            code = int(values[row, col])
            if not code or (row, col) in seen:
                continue
            count += 1
            pending = [(row, col)]
            seen.add((row, col))
            while pending:
                y, x = pending.pop()
                for dy in (-1, 0, 1):
                    for dx in (-1, 0, 1):
                        if not (dx or dy) or (connectivity == 4 and dx and dy):
                            continue
                        yy, xx = y + dy, x + dx
                        if 0 <= yy < height and 0 <= xx < width and (yy, xx) not in seen and int(values[yy, xx]) == code:
                            seen.add((yy, xx)); pending.append((yy, xx))
    return count


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--python', required=True)
    parser.add_argument('--input', type=Path, required=True)
    parser.add_argument('--root', type=Path, required=True)
    parser.add_argument('--evidence', type=Path, required=True)
    args = parser.parse_args()
    gdal.UseExceptions()
    args.root.mkdir(parents=True, exist_ok=True)
    args.evidence.parent.mkdir(parents=True, exist_ok=True)
    before = args.input.read_bytes()
    source = gdal.Open(str(args.input)); band = source.GetRasterBand(1)
    values = band.ReadAsArray(); valid = band.GetMaskBand().ReadAsArray() != 0
    nodata = band.GetNoDataValue()
    if nodata is not None: valid &= values != nodata
    valid &= np.isfinite(values)
    in_range = valid & (values >= 73) & (values <= 256)
    expected = np.where(in_range, np.where(values < 74, 1, 2), 0).astype(np.uint16)
    payload = args.root / 'input.tif'; payload.write_bytes(before)
    request = {'input':'input.tif','output':'classified.tif','band':1,'mode':'INTERVAL_CLASSIFY','breaks':[73,74,256],
        'classes':[1,2],'connectivity':None,'minimumRegionPixels':1,'intervalRule':'LEFT_CLOSED_RIGHT_OPEN_LAST_CLOSED',
        'outOfRange':'NODATA','nodataPolicy':'PRESERVE_AS_NODATA'}
    job = {'request':request,'root':str(args.root),'trustedRoots':[str(args.root)],'limits':{'maxFileBytes':16777216,
        'maxCells':100000,'maxRegions':10000,'maxTempBytes':67108864,'memoryBytes':1073741824,'timeoutMs':30000},
        'tempRoot':str(args.root),'context':{'sessionId':'public-sample','callId':'qc'}}
    job_path=args.root/'job.json'; job_path.write_text(json.dumps(job))
    backend=Path(__file__).parents[1]/'src'/'backend.py'
    run=subprocess.run([args.python,'-B',str(backend),'--job',str(job_path)],capture_output=True,text=True,timeout=40)
    if run.returncode: raise RuntimeError(run.stderr)
    receipt=json.loads(run.stdout)
    if not receipt.get('success'): raise RuntimeError(json.dumps(receipt))
    output=gdal.Open(str(args.root/'classified.tif')); actual=output.GetRasterBand(1).ReadAsArray()
    if not np.array_equal(actual,expected): raise AssertionError('GDAL output differs from independent scalar interval oracle')
    counts=[{'code':int(code),'pixels':int((expected==code).sum())} for code in (1,2) if np.any(expected==code)]
    if receipt['qc']['classCounts'] != counts: raise AssertionError('class count mismatch')
    regions={}
    region_receipts={}
    for connectivity in (4,8):
        job['request']={'input':'classified.tif','output':f'regions-{connectivity}.tif','band':1,'mode':'CONNECTED_REGIONS','breaks':[],'classes':[],'connectivity':connectivity,'minimumRegionPixels':1,'intervalRule':'LEFT_CLOSED_RIGHT_OPEN_LAST_CLOSED','outOfRange':'NODATA','nodataPolicy':'PRESERVE_AS_NODATA'}
        job_path.write_text(json.dumps(job))
        process=subprocess.run([args.python,'-B',str(backend),'--job',str(job_path)],capture_output=True,text=True,timeout=40)
        if process.returncode: raise RuntimeError(process.stderr)
        region_receipt=json.loads(process.stdout)
        region_dataset = gdal.Open(str(args.root/f'regions-{connectivity}.tif'))
        region_values = region_dataset.GetRasterBand(1).ReadAsArray()
        expected_components=components(expected,connectivity)
        if region_receipt['qc']['componentCount'] != expected_components or len(np.unique(region_values[region_values != 0])) != expected_components: raise AssertionError(f'{connectivity}-connectivity region count mismatch')
        regions[str(connectivity)]=expected_components
        region_receipts[str(connectivity)]={'receipt':region_receipt,'outputSha256':hashlib.sha256((args.root/f'regions-{connectivity}.tif').read_bytes()).hexdigest()}
    report={'classificationLevel':'D1_OFFICIAL_SAMPLE_NOT_D2_BUSINESS_DATA','sourceUrl':'https://raw.githubusercontent.com/OSGeo/gdal/master/autotest/gcore/data/byte.tif',
        'sourceProject':'OSGeo GDAL autotest sample','licenseStatus':'UNVERIFIED: sample-specific license/terms not located; no license assertion',
        'retrievedDate':'2026-11-15','sourceSha256':hashlib.sha256(before).hexdigest(),'bytes':len(before),
        'width':source.RasterXSize,'height':source.RasterYSize,'grid':{'crs':source.GetProjectionRef(),'transform':list(source.GetGeoTransform())},
        'breaks':[73,74,256],'classCountsOracle':counts,'componentsOracle4And8':regions,'toolReceipt':receipt,'regionReceipts':region_receipts,
        'outputSha256':hashlib.sha256((args.root/'classified.tif').read_bytes()).hexdigest(),
        'inputUnchanged':hashlib.sha256(before).hexdigest()==hashlib.sha256(args.input.read_bytes()).hexdigest(),
        'scienceStatus':'EXPLORATORY_ONLY','limitations':['D1_SAMPLE_ONLY','NOT_D2_BUSINESS_DATA','NOT_D3_GROUND_TRUTH']}
    args.evidence.write_text(json.dumps(report,indent=2)+'\n')
    print(json.dumps({'counts':counts,'components':regions,'inputStable':report['inputUnchanged'],'outputHash':report['outputSha256']}))


if __name__ == '__main__': main()
