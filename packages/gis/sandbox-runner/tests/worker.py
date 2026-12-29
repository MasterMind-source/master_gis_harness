"""Adversarial worker. The first staged file is the synchronization barrier."""
import json
import os
from pathlib import Path
import signal
import sys
import time

data = json.load(sys.stdin)
path = Path('/output/first')
assert 'DEEPSEEK_API_KEY' not in os.environ
assert not Path('/var/run/docker.sock').exists()
assert not Path('/run/docker.sock').exists()
assert not os.access('/input', os.W_OK)
path.write_bytes(Path('/input/data').read_bytes())
match data.get('action'):
    case 'wait':
        while not Path('/output/resume').exists():
            time.sleep(.01)
    case 'hang':
        time.sleep(60)
    case 'kill':
        # A PID namespace's init ignores self-directed signals. Propagate a
        # real child SIGKILL here. The host also kills the container directly.
        if os.getpid() == 1:
            child = os.fork()
            if child:
                _, status = os.waitpid(child, 0)
                assert os.waitstatus_to_exitcode(status) == -signal.SIGKILL
                sys.exit(128 + signal.SIGKILL)
        os.kill(os.getpid(), signal.SIGKILL)
    case 'flood':
        print('x' * 65536)
    case 'diagnostic':
        print('Traceback /private/secret', file=sys.stderr)
        print(json.dumps({'error': data['error']}))
        sys.exit(1)
    case 'exit':
        sys.exit(2)
    case 'extra':
        Path('/output/extra').touch()
    case 'link':
        Path('/output/second').symlink_to('/etc/passwd')
    case 'missing':
        pass
    case _:
        Path('/output/second').write_text('complete')
print('done')
