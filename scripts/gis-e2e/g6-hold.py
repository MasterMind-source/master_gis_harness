"""Hold a real engine child inside the test PID namespace with an unpublished file."""
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import time


def hold(**details):
    output = Path('/output')
    (output / 'partial').write_bytes(b'unpublished')
    (output / 'ready.tmp').write_text(json.dumps(details))
    (output / 'ready.tmp').rename(output / 'ready')
    time.sleep(30)
    raise TimeoutError('Owner did not terminate the sandbox')


def database(engine):
    if engine == 'postgis':
        import psycopg
        with psycopg.connect(host='/pg', dbname='gis_harness', user='gis_points_reader',
                             application_name='g6-negative') as db:
            assert db.execute('SHOW transaction_read_only').fetchone()[0] == 'on'
            assert db.execute('SELECT feature_id FROM gis_approved.points_v1 ORDER BY feature_id').fetchall() == [(1,), (2,)]
            hold(engine=engine, backendPid=db.info.backend_pid, transaction='read only')
    else:
        import sqlite3
        with sqlite3.connect('file:/input/areas.gpkg?mode=ro&immutable=1', uri=True) as db:
            db.execute('BEGIN')
            assert db.execute('SELECT count(*) FROM areas').fetchone() == (9,)
            hold(engine=engine, transaction='read only')


def report_failure(kind, error, traceback):
    import traceback as tb
    Path('/output/diagnostic').write_text(kind.__name__ + ' at line ' + str(tb.extract_tb(traceback)[-1].lineno))
    time.sleep(1)


sys.excepthook = report_failure
signal.signal(signal.SIGTERM, signal.SIG_IGN)
if len(sys.argv) > 1:
    database(sys.argv[1])
else:
    engine = json.load(sys.stdin)['engine']
    if engine in ('postgis', 'spatial'):
        subprocess.run(['/usr/bin/python3', '-IB', __file__, engine], check=True)
    else:
        match = dict(grass=b'r.neighbors', saga=b'-KERNEL_RADIUS', whitebox=b'-r=RangeFilter', otb=b'EdgeExtraction')
        with subprocess.Popen(['/usr/bin/python3', '-IB', '/app/operation.py'], stdin=subprocess.DEVNULL) as worker:
            children = Path(f'/proc/{worker.pid}/task/{worker.pid}/children')
            while worker.poll() is None:
                for pid in children.read_text().split():
                    try:
                        args = Path('/proc', pid, 'cmdline').read_bytes()
                        if match[engine] not in args or b'--help' in args:
                            continue
                        if engine == 'saga' and b'/saga/bin/saga_cmd' not in args:
                            continue
                        # A stopped child cannot cooperate with graceful shutdown.
                        os.kill(int(pid), signal.SIGSTOP)
                        state = Path('/proc', pid, 'status')
                        for _ in range(100):
                            if 'T (stopped)' in state.read_text():
                                hold(engine=engine, namespacePid=int(pid), argv=args.decode().strip('\0').split('\0'))
                            time.sleep(.001)
                    except (FileNotFoundError, ProcessLookupError):
                        continue
                time.sleep(.0005)
            raise RuntimeError('Engine exited before interruption')
