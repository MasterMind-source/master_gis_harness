"""Run bounded technical checks and emit explicit UNKNOWN legal review findings."""
from contextlib import ExitStack
import hashlib, json, os, re, resource, struct, sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent))
from files import Refusal, Snapshot, identity, publish, relative, require, workspace

TOOL = 'map.compliance_check'


def load_json(snapshot, code):
    try:
        with snapshot.destination.open('r', encoding='utf-8') as stream: return json.load(stream)
    except (ValueError, RecursionError) as error: raise Refusal(code, 'Expected bounded JSON') from error


def png_info(path):
    with path.open('rb') as stream:
        header = stream.read(24)
    require(header[:8] == b'\x89PNG\r\n\x1a\n' and header[12:16] == b'IHDR', 'MAP_FORMAT', 'Expected a PNG map')
    width, height = struct.unpack('>II', header[16:24])
    require(0 < width <= 10000 and 0 < height <= 10000, 'MAP_FORMAT', 'PNG dimensions are outside the supported range')
    return width, height


def check(id, category, result, review, message):
    return {'id': id, 'category': category, 'result': result, 'reviewRequired': review, 'message': message}


def evaluate(metadata, rules, dimensions):
    require(isinstance(metadata, dict) and isinstance(rules, dict), 'RULESET', 'Metadata and rules must be JSON objects')
    require(metadata.get('schemaVersion') == 1, 'METADATA', 'Unsupported metadata schema version')
    require(rules.get('schemaVersion') == 1 and isinstance(rules.get('ruleSetId'), str) and rules.get('ruleSetId'), 'RULESET', 'Rules must declare schemaVersion and ruleSetId')
    require(isinstance(rules.get('rules'), list) and 1 <= len(rules['rules']) <= 64, 'RULESET', 'Rules must be a bounded array')
    findings = []
    for rule in rules['rules']:
        require(isinstance(rule, dict) and isinstance(rule.get('id'), str) and isinstance(rule.get('category'), str) and isinstance(rule.get('type'), str), 'RULESET', 'Each rule needs id, category and type')
        rid, category, kind = rule['id'], rule['category'], rule['type']
        if category.lower() == 'legal':
            findings.append(check(rid, 'legal', 'UNKNOWN', True, 'Legal or jurisdictional rule requires expert review'))
            continue
        require(category.lower() == 'technical', 'RULESET', 'Rule category must be technical or legal')
        if kind == 'png_dimensions':
            expected = rule.get('expected'); require(isinstance(expected, dict) and type(expected.get('width')) is int and type(expected.get('height')) is int, 'RULESET', 'png_dimensions requires integer expected width and height')
            ok = dimensions == (expected['width'], expected['height'])
            findings.append(check(rid, 'technical', 'PASS' if ok else 'FAIL', False, 'PNG dimensions match the rule' if ok else 'PNG dimensions do not match the rule'))
        elif kind == 'metadata_required':
            field = rule.get('field'); require(isinstance(field, str) and re.fullmatch(r'[A-Za-z][A-Za-z0-9_]{0,63}', field), 'RULESET', 'metadata_required field is invalid')
            ok = isinstance(metadata.get(field), (str, int, float)) and bool(str(metadata.get(field)).strip())
            findings.append(check(rid, 'technical', 'PASS' if ok else 'FAIL', False, 'Metadata field is declared' if ok else f'Metadata field {field} is missing'))
        else:
            findings.append(check(rid, 'technical', 'UNKNOWN', True, f'Rule type {kind} is not implemented in this slice'))
    technical = [row['result'] for row in findings if row['category'] == 'technical']
    tech_status = 'FAIL' if 'FAIL' in technical else ('UNKNOWN' if 'UNKNOWN' in technical else 'PASS')
    overall = 'FAIL' if tech_status == 'FAIL' else ('UNKNOWN' if any(row['result'] == 'UNKNOWN' for row in findings) else 'PASS')
    return {'overall': overall, 'technicalStatus': tech_status, 'legalStatus': 'UNKNOWN', 'reviewRequired': True,
            'ruleSetId': rules['ruleSetId'], 'ruleSetVersion': str(rules.get('ruleSetVersion', '1')),
            'checks': findings}


def execute(job, temp):
    args, limits = job['args'], job['limits']
    require(job['tool'] == TOOL, 'INPUT', 'Unexpected compliance tool')
    require(set(args) == {'map', 'metadata', 'rules'}, 'INPUT', 'Unexpected compliance parameters')
    with ExitStack() as stack:
        root = workspace(job['root'], job['trustedRoots'], stack)
        map_path, metadata_path, rules_path = relative(args['map'], '.png'), relative(args['metadata'], '.json'), relative(args['rules'], '.json')
        map_snapshot = Snapshot(root, map_path, temp / 'map.png', limits['maxFileBytes'])
        metadata_snapshot = Snapshot(root, metadata_path, temp / 'metadata.json', limits['maxFileBytes'])
        rules_snapshot = Snapshot(root, rules_path, temp / 'rules.json', limits['maxFileBytes'])
        dimensions = png_info(map_snapshot.destination)
        summary = evaluate(load_json(metadata_snapshot, 'METADATA'), load_json(rules_snapshot, 'RULESET'), dimensions)
        report = {'schemaVersion': 1, 'tool': TOOL, 'map': map_snapshot.receipt, 'metadata': metadata_snapshot.receipt, 'rules': rules_snapshot.receipt, 'dimensions': {'width': dimensions[0], 'height': dimensions[1]}, 'summary': summary}
        content = (json.dumps(report, ensure_ascii=True, indent=2) + '\n').encode('utf-8')
        require(len(content) <= limits['maxOutputBytes'], 'OUTPUT_LIMIT', 'Compliance report exceeds maxOutputBytes')
        actual = workspace(job['root'], job['trustedRoots'], stack)
        map_snapshot.verify(actual); metadata_snapshot.verify(actual); rules_snapshot.verify(actual)
        sha = hashlib.sha256(content).hexdigest(); publish(actual, 'compliance-report.json', content, sha)
        return {'success': True, 'tool': TOOL, **job['context'], 'inputs': [map_snapshot.receipt, metadata_snapshot.receipt, rules_snapshot.receipt], 'report': {'path': 'compliance-report.json', 'sha256': sha, 'sizeBytes': len(content), 'mediaType': 'application/json'}, 'summary': summary, 'execution': {'state': 'completed'}}


def run(job):
    limits = job['limits']; resource.setrlimit(resource.RLIMIT_AS, (limits['memoryBytes'],) * 2); resource.setrlimit(resource.RLIMIT_FSIZE, (max(limits['maxFileBytes'], limits['maxOutputBytes']),) * 2)
    return execute(job, Path.cwd())


def main():
    try:
        require(len(sys.argv) == 3 and sys.argv[1] == '--job', 'CONTRACT', 'Expected a private host job file')
        with open(sys.argv[2], 'rb') as stream: data = stream.read(65537)
        require(len(data) <= 65536, 'CONTRACT', 'Host job exceeded its byte limit')
        result = run(json.loads(data))
    except Refusal as error: result = {'success': False, 'code': error.code, 'message': str(error)}
    except (MemoryError, OverflowError): result = {'success': False, 'code': 'RESOURCE_LIMIT', 'message': 'Compliance worker resource limit exceeded'}
    except FileNotFoundError: result = {'success': False, 'code': 'NOT_FOUND', 'message': 'Input or directory is missing'}
    except (OSError, ValueError, RuntimeError): result = {'success': False, 'code': 'COMPLIANCE_FAILED', 'message': 'Compliance check failed'}
    print(json.dumps(result, ensure_ascii=True, allow_nan=False, separators=(',', ':')))


if __name__ == '__main__': main()
