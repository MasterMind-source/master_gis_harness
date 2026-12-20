"""Normalize a fixed-datum GKF leveling network and verify the Gama 2.33 XML solution."""

from collections import defaultdict
from math import fsum, isclose, isfinite, sqrt
from pathlib import Path
import json
import re
import resource
import subprocess
import sys
import xml.etree.ElementTree as ET

PROFILE = json.loads(Path(__file__).with_name('backend-profile.json').read_text())
SOLVER = '/input/gama-local' if Path('/input/gama-local').is_file() else '/usr/bin/gama-local'
LIMITS = PROFILE['limits']
INPUT_NS = 'http://www.gnu.org/software/gama/gama-local'
RESULT_NS = 'http://www.gnu.org/software/gama/gama-local-adjustment'
ID = re.compile(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,47}', re.ASCII)


class Rejected(Exception):
    """Stable refusal category returned to DSH."""


def require(condition, code='INVALID_NETWORK'):
    if not condition:
        raise Rejected(code)


def number(raw, low, high, code='INVALID_NETWORK'):
    try:
        value = float(raw)
    except (ValueError, TypeError) as error:
        raise Rejected(code) from error
    require(isfinite(value) and low <= value <= high, code)
    return value


def parse(path, namespace, max_bytes, code):
    with path.open('rb') as file:
        data = file.read(max_bytes + 1)
    require(0 < len(data) <= max_bytes, 'BUDGET_EXCEEDED')
    try:
        text = data.decode('utf-8-sig')
        require(not re.search(r'<!\s*(DOCTYPE|ENTITY)\b', text, re.I), code)
        root = ET.fromstring(text)
    except (UnicodeError, ET.ParseError) as error:
        raise Rejected(code) from error
    prefix = '{' + namespace + '}'
    for element in root.iter():
        require(element.tag.startswith(prefix), code)
        element.tag = element.tag[len(prefix):]
    return root


def only(element, *attrs):
    require(element is not None and set(element.attrib) <= set(attrs))
    require(not (element.text or '').strip())
    require(all(not (child.tail or '').strip() for child in element))


def normalize(source, normalized):
    root = parse(source, INPUT_NS, LIMITS['maxInputBytes'], 'INVALID_NETWORK')
    only(root)
    require(root.tag == 'gama-local' and [child.tag for child in root] == ['network'])
    network = root[0]
    only(network, 'axes-xy', 'angles')
    require([child.tag for child in network if child.tag != 'description'] == ['parameters', 'points-observations'])
    descriptions = network.findall('description')
    require(len(descriptions) <= 1 and all(not node.attrib and len(node) == 0 for node in descriptions))
    axes = network.get('axes-xy', 'en')
    angles = network.get('angles', 'right-handed')
    require(axes in ('en', 'nw', 'se', 'ws', 'ne', 'sw', 'es', 'wn') and angles in ('left-handed', 'right-handed'))
    params = network.find('parameters')
    only(params, 'sigma-apr', 'sigma-act', 'conf-pr', 'tol-abs')
    require(len(params) == 0 and params.get('sigma-act') == 'apriori')
    sigma = number(params.get('sigma-apr'), 0.01, 1000, 'INVALID_WEIGHT')
    confidence = number(params.get('conf-pr'), 0.5, 0.999)
    require(confidence == 0.95)
    tolerance = number(params.get('tol-abs'), 0.01, 1000000)
    entries = network.find('points-observations')
    only(entries)
    height_groups = entries.findall('height-differences')
    points = entries.findall('point')
    require(len(height_groups) == 1 and len(entries) == len(points) + 1)
    require(len(points) <= LIMITS['maxPoints'] and len(height_groups[0]) <= LIMITS['maxObservations'], 'BUDGET_EXCEEDED')
    require(len(points) >= 2, 'INSUFFICIENT_NETWORK')
    fixed = {}
    unknown = set()
    for point in points:
        only(point, 'id', 'z', 'fix', 'adj')
        point_id = point.get('id', '')
        require(len(point) == 0 and ID.fullmatch(point_id) and point_id not in fixed and point_id not in unknown)
        if point.get('fix', '').lower() == 'z' and set(point.attrib) == {'id', 'z', 'fix'}:
            fixed[point_id] = number(point.get('z'), -12000, 10000)
        else:
            require(point.get('adj', '').lower() == 'z' and set(point.attrib) == {'id', 'adj'})
            unknown.add(point_id)
    require(len(fixed) == 1, 'INSUFFICIENT_NETWORK')
    out = ET.Element('gama-local', xmlns=INPUT_NS)
    out_network = ET.SubElement(out, 'network', {'axes-xy': axes, 'angles': angles})
    ET.SubElement(out_network, 'parameters', {'sigma-apr': str(sigma), 'sigma-act': 'apriori',
                                               'conf-pr': str(confidence), 'tol-abs': str(tolerance),
                                               'cov-band': '-1', 'algorithm': PROFILE['algorithm']})
    out_entries = ET.SubElement(out_network, 'points-observations')
    for point_id, height in fixed.items():
        ET.SubElement(out_entries, 'point', id=point_id, z=str(height), fix='z')
    for point_id in sorted(unknown):
        ET.SubElement(out_entries, 'point', id=point_id, adj='z')
    observed = []
    adjacency = defaultdict(set)
    out_group = ET.SubElement(out_entries, 'height-differences')
    group = height_groups[0]
    only(group)
    nodes = unknown | fixed.keys()
    for index, observation in enumerate(group, 1):
        only(observation, 'from', 'to', 'val', 'dist', 'stdev')
        source, target = observation.get('from'), observation.get('to')
        require(observation.tag == 'dh' and len(observation) == 0 and source in nodes and target in nodes and source != target)
        value = number(observation.get('val'), -22000, 22000)
        stdev, distance = observation.get('stdev'), observation.get('dist')
        require((stdev is None) != (distance is None), 'INVALID_WEIGHT')
        distance_km = None if distance is None else number(distance, 0.0001, 1000, 'INVALID_WEIGHT')
        stddev_mm = (number(stdev, 0.01, 10000, 'INVALID_WEIGHT') if distance_km is None
                     else sigma * sqrt(distance_km))
        require(0.01 <= stddev_mm <= 10000, 'INVALID_WEIGHT')
        ET.SubElement(out_group, 'dh', {'from': source, 'to': target, 'val': str(value), 'stdev': str(stddev_mm)})
        observed.append({'index': index, 'from': source, 'to': target, 'observedM': value,
                         'priorStddevM': stddev_mm / 1000, 'sourceDistanceKm': distance_km,
                         'weightModel': 'EXPLICIT_STDDEV' if distance_km is None else 'SIGMA0_SQRT_DISTANCE_KM'})
        adjacency[source].add(target)
        adjacency[target].add(source)
    reached = set(fixed)
    queue = list(reached)
    while queue:
        neighbors = adjacency[queue.pop()] - reached
        reached.update(neighbors)
        queue.extend(neighbors)
    require(reached == nodes and len(observed) > len(unknown), 'INSUFFICIENT_NETWORK')
    ET.indent(out)
    ET.ElementTree(out).write(normalized, encoding='utf-8', xml_declaration=True)
    return fixed, unknown, observed, sigma


def read_solution(path, fixed, unknown, observed, sigma):
    code = 'OUTPUT_QC_FAILED'
    root = parse(path, RESULT_NS, LIMITS['maxResultBytes'], code)

    def value(element, key, low=-1e15, high=1e15):
        return number(element.findtext(key), low, high, code)

    meta = root.find('network-general-parameters')
    require(root.tag == 'gama-local-adjustment' and meta is not None
            and meta.get('gama-local-version') == PROFILE['version']
            and meta.get('gama-local-algorithm') == PROFILE['algorithm'], code)
    equations = root.find('network-processing-summary/project-equations')
    degrees = len(observed) - len(unknown)
    require(equations is not None and equations.find('connected-network') is not None
            and value(equations, 'equations') == len(observed) and value(equations, 'unknowns') == len(unknown)
            and value(equations, 'degrees-of-freedom') == degrees and value(equations, 'defect') == 0, code)
    stats = root.find('network-processing-summary/standard-deviation')
    require(stats is not None and stats.findtext('used') == 'apriori'
            and isclose(value(stats, 'apriori'), sigma, rel_tol=1e-7)
            and value(stats, 'probability') == 0.95, code)
    passed = stats.find('passed') is not None
    require(passed != (stats.find('failed') is not None), code)

    coordinates = root.find('coordinates')
    require(coordinates is not None, code)
    anchor = coordinates.findall('fixed/point')
    require(len(anchor) == 1 and anchor[0].findtext('id') in fixed
            and abs(value(anchor[0], 'z') - fixed[anchor[0].findtext('id')]) <= 5.1e-7, code)
    adjusted = coordinates.findall('adjusted/point')
    point_ids = [point.findtext('id') for point in adjusted]
    require(len(point_ids) == len(unknown) and set(point_ids) == unknown, code)
    heights = {**fixed, **{pid: value(point, 'z', -50000, 50000) for pid, point in zip(point_ids, adjusted, strict=True)}}
    cov = coordinates.find('cov-mat')
    dim = len(point_ids)
    require(cov is not None and value(cov, 'dim') == dim and value(cov, 'band') == dim - 1, code)
    entries = cov.findall('flt')
    require(len(entries) == dim * (dim + 1) // 2, code)
    covariance = []
    cursor = 0
    for width in range(dim, 0, -1):
        row = [number(entry.text, -1e15, 1e15, code) / 1e6 for entry in entries[cursor:cursor + width]]
        require(row[0] > 0, code)
        covariance.append(row)
        cursor += width
    points = [{'id': pid, 'heightM': heights[pid], 'fixed': True, 'priorStddevM': None} for pid in fixed]
    points += [{'id': pid, 'heightM': heights[pid], 'fixed': False, 'priorStddevM': sqrt(row[0])}
               for pid, row in zip(point_ids, covariance, strict=True)]

    records = root.findall('observations/height-diff')
    require(len(records) == len(observed), code)
    for observation, record in zip(observed, records, strict=True):
        require(record.findtext('from') == observation['from'] and record.findtext('to') == observation['to'], code)
        computed = value(record, 'adj')
        require(abs(value(record, 'obs') - observation['observedM']) < 1e-8
                and abs(computed - (heights[observation['to']] - heights[observation['from']])) < 1e-8, code)
        standardized = record.find('std-residual')
        observation.update(adjustedM=computed, residualM=computed - observation['observedM'],
                           adjustedStddevM=value(record, 'stdev', 0) / 1000,
                           absoluteStandardizedResidual=None if standardized is None else
                           number(standardized.text, 0, 1e8, code))
    weighted_sum = value(equations, 'sum-of-squares', 0) / sigma**2
    direct_sum = fsum((row['residualM'] / row['priorStddevM'])**2 for row in observed)
    require(isclose(direct_sum, weighted_sum, rel_tol=1e-7, abs_tol=1e-8), code)
    variance_factor = weighted_sum / degrees
    require(isclose((value(stats, 'aposteriori', 0) / sigma)**2, variance_factor, rel_tol=2e-7, abs_tol=1e-8), code)
    summary = {'pointCount': len(points), 'fixedPointId': next(iter(fixed)), 'fixedHeightM': next(iter(fixed.values())),
               'observationCount': len(observed), 'unknownCount': len(unknown), 'degreesOfFreedom': degrees,
               'datumDefect': 0, 'weightedSumSquares': weighted_sum, 'aprioriVarianceFactor': 1,
               'aposterioriVarianceFactor': variance_factor, 'sigma0PriorMm': sigma,
               'sigma0PosteriorMm': value(stats, 'aposteriori', 0),
               'maxAbsResidualM': max(abs(row['residualM']) for row in observed),
               'globalTest': {'confidence': 0.95, 'status': 'PASS' if passed else 'FAIL',
                              'sigmaRatio': value(stats, 'ratio', 0), 'lower': value(stats, 'lower', 0),
                              'upper': value(stats, 'upper', 0)}}
    return {'statistics': summary, 'points': points, 'observations': observed,
            'heightCovariance': {'pointIds': point_ids, 'upperRowsM2': covariance, 'scale': 'APRIORI'}}


def worker():
    _, as_hard = resource.getrlimit(resource.RLIMIT_AS)
    as_limit = LIMITS['maxMemoryBytes']
    if as_hard != resource.RLIM_INFINITY:
        as_limit = min(as_limit, as_hard)
    for which, limit in ((resource.RLIMIT_AS, as_limit),
                         (resource.RLIMIT_CPU, LIMITS['cpuSeconds']),
                         (resource.RLIMIT_FSIZE, LIMITS['maxResultBytes']), (resource.RLIMIT_CORE, 0)):
        resource.setrlimit(which, (limit, limit))
    python = '.'.join(str(part) for part in sys.version_info[:3])
    probe = subprocess.run([SOLVER, '--dumpversion'], stdout=subprocess.PIPE,
                           stderr=subprocess.DEVNULL, check=False)
    require(probe.returncode == 0 and probe.stdout.strip() == PROFILE['version'].encode(), 'BACKEND_UNAVAILABLE')
    if sys.argv[1:] == ['--probe']:
        return {'status': 'ready', 'python': python, 'version': PROFILE['version']}
    inputs = normalize(Path('/input/network.gkf'), Path('/output/normalized.gkf'))
    execution = subprocess.run([SOLVER, '/output/normalized.gkf', '--algorithm', PROFILE['algorithm'],
                                '--xml', '/output/gama.xml'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)
    require(execution.returncode == 0, 'BACKEND_FAILED')
    result = read_solution(Path('/output/gama.xml'), *inputs)
    Path('/output/adjustment.json').write_text(json.dumps(result, allow_nan=False, separators=(',', ':')) + '\n')
    return {'status': 'ok', 'python': python, 'version': PROFILE['version'], 'statistics': result['statistics']}


if __name__ == '__main__':
    try:
        reply = worker()
    except Rejected as error:
        reply = {'status': 'error', 'code': str(error)}
    except (OSError, MemoryError, OverflowError):
        reply = {'status': 'error', 'code': 'BACKEND_FAILED'}
    print(json.dumps(reply, allow_nan=False))
