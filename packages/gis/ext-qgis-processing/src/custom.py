"""Run one audited Processing algorithm in the offline compute worker."""
import hashlib
import importlib.util
from pathlib import Path
import re
import sys
from types import ModuleType

from audit import NATIVE, inspect_artifact


def validate(job, require):
    args = job['args']
    identity = job['custom']
    kind = identity['artifact_kind']
    script = kind == 'qgis_script'
    name = identity['artifact']
    require(kind in ('qgis_script', 'qgis_model') and args['algorithmId'] == kind
            and args.keys() <= {'algorithmId', 'extension_id', 'snapshot_id', 'input', 'layer', 'output', 'parameters'}
            and re.fullmatch(r'[A-Za-z][A-Za-z0-9_]{0,63}\.(py|model3)', name)
            and name.endswith('.py' if script else '.model3') and name != 'adapter.py'
            and args['extension_id'] == identity['extension_id']
            and args['snapshot_id'] == identity['snapshot_id'] == job['assetSnapshotDigest']
            and identity['artifact_sha256'] == job['recipeSha256'],
            'EXTENSION_SNAPSHOT_INVALID', 'Worker and signed Processing selection differ')
    params = args.get('parameters', {})
    distance = params.get('DISTANCE')
    require(params == job['parameters'] and (not params if not script else
            set(params) == {'DISTANCE'} and type(distance) in (float, int) and 0.001 <= distance <= 100000),
            'INVALID_PARAMETERS', 'Expected a bounded script distance or no model parameters')
    return {'input': 'gpkg', 'output': 'gpkg', 'engine': 'custom', 'projectedMetres': True}, params


def execute(job, request, require):
    from qgis.core import (Qgis, QgsApplication, QgsProcessingAlgorithm, QgsProcessingContext,
                           QgsProcessingFeedback, QgsProcessingModelAlgorithm)
    from qgis.analysis import QgsNativeAlgorithms

    identity = job['custom']
    path = Path('/extension') / identity['artifact']
    data = path.read_bytes()
    require(path.is_file() and not path.is_symlink() and hashlib.sha256(data).hexdigest() == identity['artifact_sha256'],
            'EXTENSION_SNAPSHOT_INVALID', 'Mounted Processing file differs from the audited bytes')
    audited = inspect_artifact(identity['artifact_kind'], data)
    require(Qgis.QGIS_VERSION == job['version'], 'BACKEND_UNAVAILABLE', 'Install the approved PyQGIS version')
    QgsApplication.setPrefixPath('/usr', True)
    app = QgsApplication([], False)
    app.initQgis()
    registry = app.processingRegistry()
    if not registry.providerById('native'):
        registry.addProvider(QgsNativeAlgorithms())
    context = QgsProcessingContext()
    feedback = QgsProcessingFeedback()

    def run_child(algorithm, parameters, **options):
        require(algorithm in NATIVE and set(parameters) == {'INPUT', 'OUTPUT'}
                and parameters['INPUT'] == request['INPUT'] and parameters['OUTPUT'] == request['OUTPUT']
                and options.keys() <= {'context', 'feedback', 'is_child_algorithm'},
                'CAPABILITY_NOT_APPROVED', 'Use a permitted native child with the assigned source and sink')
        result, ok = registry.createAlgorithmById(algorithm).run(dict(parameters), context, feedback)
        require(ok, 'BACKEND_ERROR', 'Native Processing child failed')
        return result

    if identity['artifact_kind'] == 'qgis_script':
        processing = ModuleType('processing')
        processing.run = run_child
        sys.modules['processing'] = processing
        spec = importlib.util.spec_from_file_location('approved_processing', path)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        algorithm = getattr(module, audited)()
        require(isinstance(algorithm, QgsProcessingAlgorithm), 'SCHEMA_DRIFT', 'Expected a Processing algorithm')
        algorithm.initAlgorithm()
        expected = {'INPUT': 'source', 'DISTANCE': 'distance', 'OUTPUT': 'sink'}
        output = 'OUTPUT'
    else:
        algorithm = QgsProcessingModelAlgorithm()
        require(algorithm.fromFile(str(path)) and
                {key: child.algorithmId() for key, child in algorithm.childAlgorithms().items()} == audited,
                'SCHEMA_DRIFT', 'Model children differ from the audited graph')
        destinations = algorithm.destinationParameterDefinitions()
        require(len(destinations) == 1, 'SCHEMA_DRIFT', 'Expected one model destination')
        output = destinations[0].name()
        expected = {'INPUT': 'source', output: 'sink'}
        request[output] = request.pop('OUTPUT')
    definitions = algorithm.parameterDefinitions()
    require(len(definitions) == len(expected) and {p.name(): p.type() for p in definitions} == expected,
            'SCHEMA_DRIFT', 'Processing inputs and destination differ from the approved parameters')
    result, ok = algorithm.run(request, context, feedback)
    require(ok and result.get(output) == request[output], 'BACKEND_ERROR', 'Processing did not produce the assigned GeoPackage')
