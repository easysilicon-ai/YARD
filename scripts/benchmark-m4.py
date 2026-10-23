#!/usr/bin/env python3
"""Reproducible M4 capacity and backend-latency acceptance benchmark."""
import json
from pathlib import Path
import platform
import resource
import statistics
import subprocess
import sys
import time

ROOT = Path(__file__).resolve().parents[1]
MANIFEST = ROOT / 'examples/stress/yard.json'
ADAPTER = ROOT / 'scripts/yard.py'

def command(args, stdin=None):
    start = time.perf_counter()
    result = subprocess.run(args, input=stdin, text=True, capture_output=True, cwd=ROOT)
    elapsed = (time.perf_counter() - start) * 1000
    if result.returncode:
        raise RuntimeError(result.stdout + result.stderr)
    return result, elapsed

def rpc(action, **args):
    request = json.dumps({'manifest': str(MANIFEST), 'action': action, **args})
    result, elapsed = command([sys.executable, str(ADAPTER), 'rpc'], request)
    return json.loads(result.stdout)['result'], elapsed

def percentile(values, fraction):
    return sorted(values)[min(len(values)-1, int(len(values)*fraction))]

before = resource.getrusage(resource.RUSAGE_CHILDREN)
build_result, first_ms = command([sys.executable, str(ADAPTER), 'build', str(MANIFEST), '--force'])
after = resource.getrusage(resource.RUSAGE_CHILDREN)
project = json.loads(build_result.stdout)
root = project['root']
root_page, _ = rpc('children_page', parent=root, limit=250, offset=0)
first_scope = root_page['items'][0]['id']
leaf_page, _ = rpc('children_page', parent=first_scope, limit=250, offset=0)
leaf = leaf_page['items'][0]['id']
source_id = project['files'][0]['id']
operations = {
    'childrenPage': ('children_page', {'parent': root, 'limit': 250, 'offset': 0}),
    'instance': ('instance', {'id': leaf}),
    'symbolPage': ('symbols_page', {'instance': leaf, 'limit': 250, 'offset': 0}),
    'search': ('search', {'query': 'generated_leaf[2048]'}),
    'source': ('source', {'id': source_id}),
}
latency = {}
for name, (action, args) in operations.items():
    values = [rpc(action, **args)[1] for _ in range(25)]
    latency[name] = {
        'p50Ms': statistics.median(values),
        'p95Ms': percentile(values, .95),
        'maxMs': max(values),
    }
cached, cached_ms = command([sys.executable, str(ADAPTER), 'build', str(MANIFEST)])
peak = after.ru_maxrss
if platform.system() != 'Darwin':
    peak *= 1024
report = {
    'date': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
    'platform': platform.platform(),
    'python': platform.python_version(),
    'fixture': {
        'instances': project['instanceCount'],
        'symbols': project['symbolCount'],
        'statements': project['statementCount'],
        'edges': project['edgeCount'],
    },
    'firstIndexMs': first_ms,
    'cachedOpenMs': cached_ms,
    'peakChildRssBytes': peak,
    'latency': latency,
    'limits': {
        'firstIndexMs': 60000,
        'cachedOpenMs': 2000,
        'queryP95Ms': 150,
        'peakRssBytes': 1024**3,
    },
}
report['passed'] = (
    first_ms < report['limits']['firstIndexMs'] and
    cached_ms < report['limits']['cachedOpenMs'] and
    peak < report['limits']['peakRssBytes'] and
    all(item['p95Ms'] < report['limits']['queryP95Ms'] for item in latency.values())
)
(ROOT/'docs/m4-performance.json').write_text(json.dumps(report, indent=2) + '\n')
print(json.dumps(report, indent=2))
if not report['passed']:
    raise SystemExit(1)
