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

MANIFEST = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else MANIFEST
REPORT = Path(sys.argv[2]) if len(sys.argv) > 2 else ROOT/'docs/m4-performance.json'
# Interactive queries go through the long-lived `serve` adapter, exactly as the
# desktop host and the dev server use it; process start-up is not query latency.
SERVICE = None
def rpc(action, **args):
    global SERVICE
    if SERVICE is None:
        SERVICE = subprocess.Popen([sys.executable, str(ADAPTER), 'serve'], stdin=subprocess.PIPE,
                                   stdout=subprocess.PIPE, text=True, cwd=ROOT)
    request = json.dumps({'manifest': str(MANIFEST), 'action': action, **args})
    start = time.perf_counter()
    SERVICE.stdin.write(request + '\n'); SERVICE.stdin.flush()
    response = json.loads(SERVICE.stdout.readline())
    elapsed = (time.perf_counter() - start) * 1000
    if 'error' in response: raise RuntimeError(response['error'])
    return response['result'], elapsed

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
    'cachedSource': ('source', {'id': source_id, 'metadataOnly': True}),
    'leafTrackable': ('trackable', {'instance': leaf, 'file': source_id, 'locals': True}),
    'rootTrackable': ('trackable', {'instance': root, 'file': source_id, 'locals': True}),
    'signalSearch': ('signal_search', {'query': 'state_7', 'limit': 200}),
    'scopedSignalSearch': ('signal_search', {'query': 'generated_leaf[2048].leaf.data*'}),
    'ancestors': ('ancestors', {'id': leaf}),
    'traceDrivers': ('trace', {'id': None, 'direction': 'drivers', 'depth': 6, 'budget': 150}),
}
leaf_symbols, _ = rpc('symbols_page', instance=leaf, limit=250, offset=0)
operations['traceDrivers'][1]['id'] = next(s['id'] for s in leaf_symbols['items'] if s['name'] == 'data_out')
root_symbols, _ = rpc('symbols_page', instance=root, limit=250, offset=0)
chain = next((s for s in root_symbols['items'] if s['name'] == 'chain'), None)
if chain and chain.get('arrayRanges'):
    low, high = chain['arrayRanges'][0]
    for direction in ('drivers', 'loads'):
        operations['element' + direction.title()] = ('trace', {
            'id': chain['id'], 'direction': direction, 'indices': [(low + high) // 2],
            'direct': True, 'depth': 32, 'budget': 1000,
        })
latency = {}
for name, (action, args) in operations.items():
    result, _ = rpc(action, **args)  # warm the persistent service and SQLite page cache
    if action == 'trackable' and not result:
        raise RuntimeError(f'{name} did not find any source tokens')
    if action == 'trace' and not result['edges']:
        raise RuntimeError(f'{name} did not find any edges')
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
    'adapterMode': 'serve',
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
REPORT.write_text(json.dumps(report, indent=2) + '\n')
print(json.dumps(report, indent=2))
if not report['passed']:
    raise SystemExit(1)
