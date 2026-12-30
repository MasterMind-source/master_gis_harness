"""Run bounded technical checks and emit explicit UNKNOWN legal review findings."""
from contextlib import ExitStack
import hashlib, json, math, re, resource, struct, sys, zlib
from shutil import copyfile
from tempfile import TemporaryDirectory
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent))
from rule_pack import verify_pack
from files import Refusal, Snapshot, identity, publish, relative, require, workspace

TOOL = 'map.compliance_check'

REFUSAL_DIAGNOSTICS = {
    'INPUT': ('INVALID_INPUT', 'input', 'INVALID'),
    'INPUT_SIZE': ('INVALID_INPUT', 'input', 'INVALID'),
    'MAP_FORMAT': ('INVALID_INPUT', 'input', 'INVALID'),
    'METADATA': ('SCHEMA_INVALID', 'input', 'INVALID'),
    'RULESET': ('SCHEMA_INVALID', 'input', 'INVALID'),
    'ASSET_SNAPSHOT_DRIFT': ('INVALID_INPUT', 'input', 'MISMATCH'),
    'INPUT_CHANGED': ('INVALID_INPUT', 'input', 'MISMATCH'),
    'PATH': ('INVALID_INPUT', 'input', 'INVALID'),
    'SIDECAR': ('INVALID_INPUT', 'input', 'UNSUPPORTED'),
    'SYMLINK': ('INVALID_INPUT', 'input', 'UNSUPPORTED'),
    'WORKSPACE': ('INVALID_INPUT', 'input', 'INVALID'),
    'OUTPUT_LIMIT': ('RESOURCE_LIMIT', 'export', 'LIMIT_EXCEEDED'),
    'OUTPUT_CHANGED': ('OUTPUT_QC_FAILED', 'export', 'MISMATCH'),
}


def failure_diagnostic(error):
    """Map a worker exception to the Host's closed diagnostic fields."""
    fallback = ('COMPLIANCE_FAILED', 'execute', 'FAILED')
    if isinstance(error, Refusal):
        fields = REFUSAL_DIAGNOSTICS.get(error.code, fallback)
    elif isinstance(error, (MemoryError, OverflowError)):
        fields = ('RESOURCE_LIMIT', 'execute', 'LIMIT_EXCEEDED')
    elif isinstance(error, FileNotFoundError):
        fields = ('INVALID_INPUT', 'input', 'MISSING')
    elif isinstance(error, (json.JSONDecodeError, UnicodeDecodeError)):
        fields = ('INVALID_INPUT', 'input', 'INVALID')
    else:
        fields = fallback
    code, phase, reason = fields
    return dict(code=code, phase=phase, reason=reason)


def load_json(snapshot, code):
    def finite(value):
        number = float(value)
        require(math.isfinite(number), code, 'Expected a finite JSON number')
        return number

    try:
        with snapshot.destination.open('r', encoding='utf-8') as stream:
            data = json.load(stream, parse_constant=finite, parse_float=finite)
    except (ValueError, RecursionError) as error: raise Refusal(code, 'Expected bounded JSON') from error
    require(isinstance(data, dict) and type(data.get('schemaVersion')) is int and data['schemaVersion'] == 1,
            code, 'Expected a JSON object with schemaVersion 1')
    return data


def valid_dimension(value):
    return type(value) is int and 0 < value <= 10000


def png_info(path):
    # Verify chunk framing and checksums without inflating untrusted image data.
    with path.open('rb') as stream:
        def read(size):
            data = stream.read(size)
            require(len(data) == size, 'MAP_FORMAT', 'Truncated PNG map')
            return data

        require(read(8) == b'\x89PNG\r\n\x1a\n', 'MAP_FORMAT', 'Expected a PNG map')
        dimensions = None
        has_data = False
        while True:
            length, kind = struct.unpack('>I4s', read(8))
            crc = zlib.crc32(kind)
            if dimensions is None:
                require(kind == b'IHDR' and length == 13, 'MAP_FORMAT', 'Expected a PNG header')
                header = read(length)
                dimensions = struct.unpack('>II', header[:8])
                require(all(map(valid_dimension, dimensions)), 'MAP_FORMAT', 'PNG dimensions are outside the supported range')
                crc = zlib.crc32(header, crc)
            else:
                require(kind != b'IHDR', 'MAP_FORMAT', 'Duplicate PNG header')
                has_data |= kind == b'IDAT' and length > 0
                remaining = length
                while remaining:
                    block = read(min(remaining, 65536))
                    crc = zlib.crc32(block, crc)
                    remaining -= len(block)
            require(crc == int.from_bytes(read(4), 'big'), 'MAP_FORMAT', 'PNG checksum mismatch')
            if kind == b'IEND':
                require(has_data and length == 0 and not stream.read(1), 'MAP_FORMAT', 'Invalid PNG image or terminator')
                return dimensions


def check(id, category, result, review, message):
    return {'id': id, 'category': category, 'result': result, 'reviewRequired': review, 'message': message}


def evaluate(metadata, rules, dimensions, *, packed=False):
    require(isinstance(rules.get('ruleSetId'), str) and rules['ruleSetId'].strip(), 'RULESET', 'Rules must declare ruleSetId')
    require(isinstance(rules.get('rules'), list) and 1 <= len(rules['rules']) <= 64, 'RULESET', 'Rules must be a bounded array')
    findings = []
    for rule in rules['rules']:
        require(isinstance(rule, dict) and all(isinstance(rule.get(key), str) and rule[key].strip() for key in ('id', 'category', 'type')), 'RULESET', 'Each rule needs id, category and type')
        rid, category, kind = rule['id'], rule['category'], rule['type']
        if category.lower() == 'legal':
            findings.append(check(rid, 'legal', 'UNKNOWN', True, 'Legal or jurisdictional rule requires expert review'))
            continue
        require(category.lower() == 'technical', 'RULESET', 'Rule category must be technical or legal')
        failed = 'WARN' if packed and rule.get('severity') == 'warn' else 'FAIL'
        if kind == 'png_dimensions':
            expected = rule.get('expected')
            require(isinstance(expected, dict) and (packed or all(valid_dimension(expected.get(k)) for k in ('width', 'height'))),
                    'RULESET', 'png_dimensions requires integer width and height from 1 to 10000')
            ok = dimensions == (expected['width'], expected['height'])
            findings.append(check(rid, 'technical', 'PASS' if ok else failed, False, 'PNG dimensions match the rule' if ok else 'PNG dimensions do not match the rule'))
        elif kind == 'metadata_required':
            field = rule.get('field'); require(isinstance(field, str) and re.fullmatch(r'[A-Za-z][A-Za-z0-9_]{0,63}', field), 'RULESET', 'metadata_required field is invalid')
            ok = isinstance(metadata.get(field), (str, int, float)) and bool(str(metadata.get(field)).strip())
            findings.append(check(rid, 'technical', 'PASS' if ok else failed, False, 'Metadata field is declared' if ok else f'Metadata field {field} is missing'))
        else:
            findings.append(check(rid, 'technical', 'UNKNOWN', True, f'Rule type {kind} is not implemented in this slice'))
    technical = [row['result'] for row in findings if row['category'] == 'technical']
    tech_status = 'FAIL' if 'FAIL' in technical else ('UNKNOWN' if 'UNKNOWN' in technical else ('WARN' if 'WARN' in technical else 'PASS'))
    overall = 'FAIL' if tech_status == 'FAIL' else ('UNKNOWN' if any(row['result'] == 'UNKNOWN' for row in findings) else tech_status)
    return {'overall': overall, 'technicalStatus': tech_status, 'legalStatus': 'UNKNOWN', 'reviewRequired': True,
            'ruleSetId': rules['ruleSetId'], 'ruleSetVersion': str(rules.get('ruleSetVersion', '1')),
            'checks': findings}


def execute(job, temp, inputs=Path('/input')):
    args, limits = job['args'], job['limits']
    require(job['tool'] == TOOL, 'INPUT', 'Unexpected compliance tool')
    pinned = job.get('rulePin')
    expected = {'map', 'metadata', 'rulePack', 'assetSnapshotDigest'} if pinned else {'map', 'metadata', 'rules'}
    require(set(args) == expected, 'INPUT', 'Unexpected compliance parameters')
    if pinned:
        require(args['assetSnapshotDigest'] == pinned['assetSnapshotDigest']
                and args['rulePack'] == {'packId': pinned['packId'], 'file': pinned['file']},
                'ASSET_SNAPSHOT_DRIFT', 'Rule selection differs from the pinned snapshot')
    with ExitStack() as stack:
        root = workspace(job['root'], job['trustedRoots'], stack)
        map_path, metadata_path = relative(args['map'], '.png'), relative(args['metadata'], '.json')
        map_snapshot = Snapshot(root, map_path, temp / 'map.png', limits['maxFileBytes'])
        metadata_snapshot = Snapshot(root, metadata_path, temp / 'metadata.json', limits['maxFileBytes'])
        rules_snapshot = None
        if pinned:
            rules = verify_pack(pinned, inputs, temp)
            rule_entry = {'path': pinned['packId'] + ':' + pinned['file'], 'sha256': pinned['sha256'], 'sizeBytes': pinned['bytes']}
        else:
            rules_path = relative(args['rules'], '.json')
            require(metadata_path != rules_path, 'INPUT', 'Supply distinct metadata and rule files')
            rules_snapshot = Snapshot(root, rules_path, temp / 'rules.json', limits['maxFileBytes'])
            rules = load_json(rules_snapshot, 'RULESET')
            rule_entry = rules_snapshot.receipt
        dimensions = png_info(map_snapshot.destination)
        summary = evaluate(load_json(metadata_snapshot, 'METADATA'), rules, dimensions, packed=bool(pinned))
        report = {'schemaVersion': 1, 'tool': TOOL, 'map': map_snapshot.receipt, 'metadata': metadata_snapshot.receipt,
                  'rules': rule_entry, 'dimensions': {'width': dimensions[0], 'height': dimensions[1]}, 'summary': summary}
        asset = {'assetSnapshotDigest': pinned['assetSnapshotDigest']} if pinned else {}
        report.update(asset)
        content = (json.dumps(report, ensure_ascii=True, indent=2) + '\n').encode('utf-8')
        require(len(content) <= limits['maxOutputBytes'], 'OUTPUT_LIMIT', 'Compliance report exceeds maxOutputBytes')
        actual = workspace(job['root'], job['trustedRoots'], stack)
        map_snapshot.verify(actual)
        metadata_snapshot.verify(actual)
        if rules_snapshot:
            rules_snapshot.verify(actual)
        sha = hashlib.sha256(content).hexdigest(); publish(actual, 'compliance-report.json', content, sha)
        return {'success': True, 'tool': TOOL, **job['context'], **asset, 'inputs': [map_snapshot.receipt, metadata_snapshot.receipt, rule_entry], 'report': {'path': 'compliance-report.json', 'sha256': sha, 'sizeBytes': len(content), 'mediaType': 'application/json'}, 'summary': summary, 'execution': {'state': 'completed'}}


def run(job, temp=None):
    limits = job['limits']
    _, as_hard = resource.getrlimit(resource.RLIMIT_AS)
    as_limit = limits['memoryBytes']
    if as_hard != resource.RLIM_INFINITY:
        as_limit = min(as_limit, as_hard)
    resource.setrlimit(resource.RLIMIT_AS, (as_limit, as_limit))
    resource.setrlimit(resource.RLIMIT_FSIZE, (max(limits['maxFileBytes'], limits['maxOutputBytes']),) * 2)
    return execute(job, temp if temp is not None else Path.cwd())


def read_job(path):
    with open(path, 'rb') as stream:
        data = stream.read(65537)
    require(len(data) <= 65536, 'CONTRACT', 'Host job exceeded its byte limit')
    return json.loads(data)


def run_pinned(job, inputs, output):
    """Keep the workspace shim private to the single sandbox and publish its report to staging."""
    with TemporaryDirectory(prefix='.compliance-', dir=output) as temporary:
        scratch = Path(temporary)
        root = scratch / 'workspace'
        root.mkdir()
        for field, alias, suffix in (('map', 'source.png', '.png'), ('metadata', 'metadata.json', '.json')):
            target = root / relative(job['args'][field], suffix)
            target.parent.mkdir(parents=True, exist_ok=True)
            copyfile(inputs / alias, target)
        result = run({**job, 'root': str(root), 'trustedRoots': [str(root)]}, scratch)
        (root / 'compliance-report.json').rename(output / 'compliance-report.json')
        return result


def main():
    """Write one success or closed failure reply for the current job."""
    try:
        if sys.argv[1:] == ['--pinned']:
            inputs = Path('/input')
            result = run_pinned(read_job(inputs / 'job.json'), inputs, Path('/output'))
        else:
            require(len(sys.argv) == 3 and sys.argv[1] == '--job', 'CONTRACT', 'Expected a private host job file')
            result = run(read_job(sys.argv[2]))
        reply = json.dumps(result, ensure_ascii=True, allow_nan=False, separators=(',', ':'))
    except Exception as error:
        reply = json.dumps({'success': False, 'error': failure_diagnostic(error)}, separators=(',', ':'))
    print(reply)


if __name__ == '__main__': main()
