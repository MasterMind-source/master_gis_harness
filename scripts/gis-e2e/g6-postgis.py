"""Provision one disposable PostGIS peer for a serial G6 command and audit its database."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
import uuid

image = 'gis-oci-cpu:v7'
label = 'gis-g6-' + uuid.uuid4().hex
flags = ['--pull=never', '--network=none', '--read-only', '--cap-drop=ALL',
         '--security-opt=no-new-privileges', '--pids-limit=128', '--memory=1g',
         '--memory-swap=1g', '--cpus=1', '--label=' + label]
report = {'image': image, 'flags': flags, 'sql': []}


def docker(*args):
    return subprocess.check_output(['docker', *args], text=True, timeout=40).strip()


def query(statement, *, reader=False, role=None, db='gis_harness', denied=None):
    user = role or ('gis_points_reader' if reader else 'fixture_admin')
    cmd = ['docker', 'exec', client if reader else admin, 'psql', '-XAtw', '-v', 'ON_ERROR_STOP=1',
           '-v', 'VERBOSITY=verbose', '-h', '/pg', '-U', user, '-d', db, '-c', statement]
    result = subprocess.run(cmd, capture_output=True, text=True, timeout=15)
    value = result.stdout.strip()
    report['sql'].append(dict(sql=statement, user=user, db=db, uid=1000 if reader else 26,
                              exit=result.returncode, value=value, error=result.stderr.strip()))
    if denied:
        assert result.returncode and denied in result.stderr, report['sql'][-1]
    else:
        assert not result.returncode, report['sql'][-1]
    return value


def audit_reader():
    global client
    client = docker('create', *flags, '--user=1000:1000',
                    f'--mount=type=volume,src={volume},dst=/pg,readonly,volume-nocopy', image, 'sleep', '120')
    try:
        docker('start', client)
        info, = json.loads(docker('inspect', client))
        mount, = info['Mounts']
        assert info['Image'] == report['digest'] and docker('exec', client, 'id', '-u') == '1000'
        assert mount['Name'] == volume and mount['Destination'] == '/pg' and not mount['RW']
        report.update(client=client, clientMount=mount, clientUid=1000)
        assert query("SELECT current_user,current_setting('transaction_read_only'),inet_server_addr() IS NULL",
                     reader=True) == 'gis_points_reader|on|t'
        query('SELECT 1', reader=True, role='fixture_admin', denied='Peer authentication failed')
        query('DELETE FROM gis_approved.points_v1', reader=True, denied='25006')
        for sql in ['INSERT INTO gis_approved.points_v1 SELECT * FROM gis_approved.points_v1',
                    'UPDATE gis_approved.points_v1 SET feature_id=3', 'DELETE FROM gis_approved.points_v1',
                    'DROP TABLE gis_approved.points_v1', 'CREATE TABLE gis_approved.bad(i integer)']:
            query('BEGIN READ WRITE; ' + sql + '; ROLLBACK', reader=True, denied='42501')
    finally:
        docker('rm', '-fv', client)


if __name__ == '__main__':
    out = Path(sys.argv[1])
    assert not out.exists() and sys.argv[2:] and os.getuid() == 1000
    report['digest'] = docker('image', 'inspect', '--format={{.Id}}', image)
    assert report['digest'].startswith('sha256:30aa7e485be7')
    before = set(docker('volume', 'ls', '-q').splitlines())
    volume = None
    try:
        admin = docker('create', *flags, '--user=26:26', '--tmpfs=/tmp:rw,nosuid,nodev,noexec,size=384m',
                       '--volume=/pg', image, 'sh', '-ec',
                       'initdb -D /tmp/data -U fixture_admin --auth-local=peer --auth-host=reject --no-locale -E UTF8\n'
                       'exec postgres -D /tmp/data -k /pg -c listen_addresses= -c shared_buffers=24MB -c max_connections=8')
        docker('start', admin)
        item, = json.loads(docker('inspect', admin))
        assert item['Image'] == report['digest'] and docker('exec', admin, 'id', '-u') == '26'
        mount, = [m for m in item['Mounts'] if m['Destination'] == '/pg']
        volume = mount['Name']
        info, = json.loads(docker('volume', 'inspect', volume))
        assert re.fullmatch('[a-f0-9]{64}', volume) and volume not in before
        assert mount['Type'] == 'volume' and mount['RW'] and info['Driver'] == 'local' and not info.get('Options')
        report.update(admin=admin, adminUid=26, adminMount=mount, driver=info['Driver'])
        for _ in range(60):
            if not subprocess.run(['docker', 'exec', admin, 'pg_isready', '-q', '-h', '/pg',
                                   '-U', 'fixture_admin', '-d', 'postgres'], timeout=6).returncode:
                break
            time.sleep(.2)
        else:
            raise TimeoutError('Private PostGIS startup')
        query('CREATE ROLE gis_points_reader LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE; '
              'ALTER ROLE gis_points_reader SET default_transaction_read_only=on', db='postgres')
        query('CREATE DATABASE gis_harness', db='postgres')
        query((Path(__file__).resolve().parents[2] / 'docker/gis-oci-cpu/points.sql').read_text())
        oid = query("SELECT 'gis_approved.points_v1'::regclass::oid")
        assert query("SELECT current_setting('listen_addresses'),inet_server_addr() IS NULL") == '|t'
        audit_reader()
        subprocess.run(sys.argv[2:], check=True, env={**os.environ, 'GIS_G6_ADMIN': admin, 'GIS_G6_OID': oid})
        assert query("SELECT count(*) FROM pg_stat_activity WHERE usename='gis_points_reader'") == '0'
        assert query('SELECT feature_id,gis_postgis.ST_X(geom),gis_postgis.ST_Y(geom) '
                     'FROM gis_approved.points_v1 ORDER BY feature_id') == '1|500000|4500000\n2|500100|4500000'
        report['ids'] = query('SELECT feature_id FROM gis_approved.points_v1 WHERE gis_postgis.ST_Distance('
                              'geom,gis_postgis.ST_SetSRID(gis_postgis.ST_Point(500000,4500000),26918)) <= 10 '
                              'ORDER BY feature_id').splitlines()
        assert report['ids'] == ['1']
        report['passed'] = True
    finally:
        for cid in docker('ps', '-aq', '--filter', 'label=' + label).splitlines():
            docker('rm', '-fv', cid)
        report['residualContainers'] = docker('ps', '-aq', '--filter', 'label=' + label).splitlines()
        report['residualVolumes'] = sorted(set(docker('volume', 'ls', '-q').splitlines()) - before)
        out.write_text(json.dumps(report, indent=2) + '\n')
        assert not report['residualContainers'] and not report['residualVolumes']
