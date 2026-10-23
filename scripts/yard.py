#!/usr/bin/env python3
"""Verilator semantic adapter. JSON RPC over stdio; SQLite stores source snapshots.

HDL identity comes from the elaborated AST of the simulator selected in the
manifest. Approximate AST columns are anchored back to exact source tokens.
"""
from __future__ import annotations
import argparse
from contextlib import contextmanager, closing
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import sqlite3
import subprocess
import sys
import time
import platform
import shutil
import atexit
import signal

SCHEMA = 2
ADAPTER_VERSION = '0.2.2'
from trace_index import build_trace, trace_query

TRANSIENT_FILES = set()
def cleanup_transients():
    for path in tuple(TRANSIENT_FILES):
        try: Path(path).unlink(missing_ok=True)
        except OSError: pass
atexit.register(cleanup_transients)

def progress(stage, percent, message, **details):
    """Emit machine-readable progress without contaminating the JSON result."""
    payload = {'stage': stage, 'percent': percent, 'message': message, **details}
    print('YARD_PROGRESS:' + encode(payload), file=sys.stderr, flush=True)
APP = Path(__file__).resolve().parents[1]

def encode(obj):
    return json.dumps(obj, ensure_ascii=False, separators=(',', ':'))

def digest(data):
    return hashlib.sha256(data if isinstance(data, bytes) else encode(data).encode()).hexdigest()

def filehash(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for block in iter(lambda: f.read(1024 * 1024), b''):
            h.update(block)
    return h.hexdigest()

def normalize_token_location(position, token, source_lines):
    """Anchor an approximate Verilator location to the real source token.

    Verilator locations are exact for many VAR/VARREF nodes, but locations on
    initialized declarations, macro-expanded expressions, and long instance
    connections can point at a neighboring token.  Keep the semantic identity
    from the AST and use its line/column only as a nearest-match hint.
    """
    if not position or not token:
        return None
    lines = source_lines.get(position['file'], ())
    line_number = position['line']
    if position['endLine'] != line_number or not (1 <= line_number <= len(lines)):
        return None
    line = lines[line_number - 1]
    start = max(0, position['column'] - 1)
    end = max(start, position['endColumn'] - 1)
    current = line[start:end]
    if current in (token, '\\' + token):
        return position

    identifier = r'A-Za-z0-9_$'
    patterns = [rf'(?<![{identifier}]){re.escape(token)}(?![{identifier}])']
    # name() strips the leading slash from escaped SystemVerilog identifiers.
    patterns.append(r'\\' + re.escape(token) + r'(?=\s)')
    matches = {}
    for pattern in patterns:
        for match in re.finditer(pattern, line):
            matches[(match.start(), match.end())] = match
    if not matches:
        return None
    match = min(matches.values(), key=lambda item: (abs(item.start() - start), item.start()))

    # Monaco columns count UTF-16 code units. HDL identifiers are ASCII, but
    # comments or strings earlier on the line may not be.
    column = len(line[:match.start()].encode('utf-16-le')) // 2 + 1
    end_column = len(line[:match.end()].encode('utf-16-le')) // 2 + 1
    return {
        'file': position['file'],
        'line': line_number,
        'column': column,
        'endLine': line_number,
        'endColumn': end_column,
    }

def walk(node):
    stack = [node]
    while stack:
        item = stack.pop()
        if isinstance(item, dict):
            if 'type' in item:
                yield item
            stack.extend(reversed([v for v in item.values() if isinstance(v, (dict, list))]))
        elif isinstance(item, list):
            stack.extend(reversed(item))

def children(node):
    return [v for v in node.values() if isinstance(v, (dict, list))]

def manifest(path):
    p = Path(path).expanduser().resolve()
    config = json.loads(p.read_text())
    if config.get('schema') != 1 or not config.get('top'):
        raise ValueError('Project requires schema: 1 and top')
    root = (p.parent / os.path.expandvars(config.get('root', '.'))).resolve()
    tool = Path(os.path.expandvars(config.get('verilator', str(APP.parent / 'verilator/bin/verilator'))))
    if not tool.is_absolute(): tool = root / tool
    config.update(manifest=str(p), root=str(root), verilator=str(tool.resolve()))
    cache = Path(config.get('cache', str(p.parent / '.yard')))
    if not cache.is_absolute(): cache = p.parent / cache
    config['cache'] = str(cache.resolve())
    return config

@contextmanager
def database(config):
    p = Path(config['cache']) / 'design.sqlite'
    if not p.exists(): raise ValueError('Project has no index. Build the index first.')
    conn = sqlite3.connect(p, timeout=30)
    conn.row_factory = sqlite3.Row
    try:
        with conn: yield conn
    finally:
        conn.close()

def get_meta(conn, key):
    row = conn.execute('select value from meta where key=?', (key,)).fetchone()
    return json.loads(row[0]) if row else None

def put_meta(conn, key, value):
    conn.execute('insert or replace into meta values (?,?)', (key, encode(value)))

def source_changes(conn):
    changes = []
    for row in conn.execute('select id,path,hash from sources'):
        path = Path(row['path'])
        if not path.is_file() or filehash(path) != row['hash']:
            changes.append({'id': row['id'], 'path': row['path'], 'state': 'changed' if path.is_file() else 'missing'})
    return changes

def environment_fingerprint(config):
    """Track environment substitutions used by filelists without treating them as shell."""
    names = {'VERILATOR_ROOT', 'VERILATOR_BIN'}
    seen = set()
    def scan(text, base):
        for braced, plain in re.findall(r'\$\{(\w+)\}|\$(\w+)', text): names.add(braced or plain)
        tokens = shlex.split(re.sub(r'/\*.*?\*/|//[^\n]*', '', os.path.expandvars(text), flags=re.S), comments=True)
        for index, token in enumerate(tokens[:-1]):
            if token in ('-f', '-F'):
                path = (base / tokens[index+1]).resolve()
                if path.is_file() and path not in seen:
                    seen.add(path); scan(path.read_text(), path.parent if token == '-F' else base)
    for braced, plain in re.findall(r'\$\{(\w+)\}|\$(\w+)', encode(config)): names.add(braced or plain)
    base = Path(config['root'])
    for item in config.get('filelists', []):
        path = (base / os.path.expandvars(item)).resolve()
        if path.exists(): seen.add(path); scan(path.read_text(), base)
    return {name: os.environ.get(name) for name in sorted(names)}

def compile_args(config):
    args = ['--top-module', config['top']]
    args += config.get('flags', [])
    for inc in config.get('include_dirs', []): args += ['-I' + str((Path(config['root']) / os.path.expandvars(inc)).resolve())]
    for define in config.get('defines', []): args += ['+define+' + define]
    for key, value in config.get('parameters', {}).items(): args += [f'-G{key}={value}']
    for filelist in config.get('filelists', []): args += ['-f', str((Path(config['root']) / os.path.expandvars(filelist)).resolve())]
    args += [str((Path(config['root']) / os.path.expandvars(s)).resolve()) for s in config.get('sources', [])]
    # Output mode and object directory belong to Yard, never to an embedded filelist.
    prohibited = ['--Mdir', '--json-only', '--binary', '--build', '--xml-only', '--cc', '--sc', '--lint-only']
    if any(a.split('=')[0] in prohibited for a in config.get('flags', [])):
        raise ValueError('flags must contain language/trace options, not output/build modes')
    return args

def execute(args, root, logfile, timeout=300):
    env = dict(os.environ, LC_ALL='C', LANG='C')
    start = time.monotonic()
    with open(logfile, 'w') as out:
        result = subprocess.run(args, cwd=root, env=env, stdout=out, stderr=subprocess.STDOUT, timeout=timeout)
    if result.returncode:
        tail = Path(logfile).read_text(errors='replace')[-12000:]
        raise RuntimeError(f'Command failed ({result.returncode}); {logfile}\n{tail}')
    return round(time.monotonic() - start, 4)

def build(config, force=False, simulate=False):
    cache = Path(config['cache']); cache.mkdir(parents=True, exist_ok=True)
    progress('lock', 2, '等待工程构建锁', log=str(cache / 'index.log'))
    with open(cache / 'build.lock', 'a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        return build_locked(config, force, simulate)

def build_locked(config, force=False, simulate=False):
    cache = Path(config['cache']); cache.mkdir(parents=True, exist_ok=True)
    tool = config['verilator']
    progress('preflight', 5, '检查 Verilator 与工程配置')
    version = subprocess.check_output([tool, '--version'], env=dict(os.environ, LC_ALL='C', LANG='C'), text=True).strip()
    binary = Path(tool).parent / 'verilator_bin'
    signature = digest([SCHEMA, ADAPTER_VERSION, config, environment_fingerprint(config), version,
                        filehash(tool), filehash(binary) if binary.exists() else None])
    dbpath = cache / 'design.sqlite'
    cache_hit = False
    if dbpath.exists() and not force:
        with database(config) as old:
            cache_hit = get_meta(old, 'signature') == signature and not source_changes(old)
    if not cache_hit:
        progress('elaborate', 12, '展开 SystemVerilog 设计', log=str(cache / 'index.log'))
        obj = cache / 'elab'; obj.mkdir(exist_ok=True)
        args = [tool, *compile_args(config), '--json-only', '--debug-exit-elab', '--no-json-edit-nums', '--no-json-ids', '--Mdir', str(obj)]
        seconds = execute(args, config['root'], cache / 'index.log')
        progress('parse', 36, '读取 Verilator 语义导出')
        tree = json.loads((obj / f"V{config['top']}.tree.json").read_text())
        progress('dependencies', 43, '收集预处理依赖', log=str(cache / 'preprocessed.sv'))
        execute([tool, *compile_args(config), '-E'], config['root'], cache / 'preprocessed.sv')
        tempdb = cache / 'design.new.sqlite'
        if tempdb.exists(): tempdb.unlink()
        TRANSIENT_FILES.add(tempdb)
        with closing(sqlite3.connect(tempdb)) as conn, conn:
            progress('index', 52, '建立实例、符号与源码索引')
            conn.executescript('''
                create table meta(key text primary key,value text not null);
                create table sources(id text primary key,path text unique,hash text,content text);
                create table instances(id text primary key,parent text,path text unique,payload text);
                create index instance_parent on instances(parent);
                create table symbols(id text primary key,instance text,name text,payload text);
                create index symbol_instance on symbols(instance);
                create table refs(symbol text,file text,line integer,col integer,endline integer,endcol integer,access text);
                create index reference_symbol on refs(symbol);
                create index reference_location on refs(file,line);
            ''')
            files = {}
            dependencies = [Path(config['manifest'])]
            if config.get('simulation', {}).get('harness'): dependencies.append((Path(config['root']) / config['simulation']['harness']).resolve())
            dependencies += [(Path(config['root']) / os.path.expandvars(f)).resolve() for f in config.get('filelists', [])]
            # Early-exit dumps do not emit .meta.json; no-json-ids retains full paths.
            rawfiles = {n.get('loc', '').rsplit(',', 1)[0] for n in walk(tree)}
            rawfiles.update(re.findall(r'^`line \d+ "([^"]+)"', (cache / 'preprocessed.sv').read_text(errors='replace'), re.M))
            for raw in rawfiles:
                if not raw or raw.startswith('<'): continue
                path = (Path(config['root']) / raw).resolve()
                if path.is_file(): files[raw] = str(path); dependencies.append(path)
            visited_lists = set()
            def collect_lists(path, base):
                path = path.resolve()
                if path in visited_lists: return
                visited_lists.add(path); dependencies.append(path)
                text = re.sub(r'/\*.*?\*/|//[^\n]*', '', path.read_text(), flags=re.S)
                tokens = shlex.split(os.path.expandvars(text), comments=True)
                for index, token in enumerate(tokens[:-1]):
                    if token in ('-f', '-F'):
                        nested = (base / tokens[index+1]).resolve()
                        collect_lists(nested, nested.parent if token == '-F' else base)
            for path in config.get('filelists', []): collect_lists(Path(config['root']) / os.path.expandvars(path), Path(config['root']))
            source_lines = {}
            for path in sorted(set(dependencies)):
                source_id = digest(str(path))[:20]
                content = path.read_text(errors='replace')
                conn.execute('insert or ignore into sources values (?,?,?,?)', (source_id, str(path), filehash(path), content))
                source_lines[source_id] = content.splitlines()
            nodes = {n['addr']: n for n in walk(tree) if n.get('addr')}
            modules = [n for n in nodes.values() if n['type'] in ('MODULE', 'IFACE')]
            tops = [n for n in modules if n.get('name') == config['top']]
            if len(tops) != 1: raise ValueError(f"Expected one elaborated top {config['top']}; got {len(tops)}")
            diagnostics = []
            def loc(n):
                match = re.fullmatch(r'(.+),(\d+):(\d+),(\d+):(\d+)', n.get('loc', ''))
                if not match or match[1] not in files: return None
                return {'file': digest(files[match[1]])[:20], 'line': int(match[2]), 'column': int(match[3]), 'endLine': int(match[4]), 'endColumn': int(match[5])}
            def name(n):
                text = n.get('verilogName') or n.get('name', '')
                if text.startswith('\\'): return text[1:].rstrip()
                return text
            def token_loc(n, token):
                return normalize_token_location(loc(n), token, source_lines)
            def integer(n):
                value = n.get('name', '').replace('_', '')
                match = re.fullmatch(r"(\d+)'(s?)([hbod])([0-9a-f]+)", value, re.I)
                if not match: return int(value)
                bits, signed, base, digits = match.groups()
                result = int(digits, {'h':16,'b':2,'o':8,'d':10}[base.lower()])
                if signed and result >= 1 << (int(bits)-1): result -= 1 << int(bits)
                return result
            def bounds(n):
                return integer(n['leftp'][0]), integer(n['rightp'][0])
            def width(n, seen=None):
                seen = set() if seen is None else seen
                addr = n.get('addr')
                if addr in seen: return None
                seen.add(addr)
                if n.get('type') == 'BASICDTYPE':
                    r = re.fullmatch(r'(-?\d+):(-?\d+)', n.get('range', ''))
                    if r: return abs(int(r[1])-int(r[2]))+1
                    return 1 if n.get('keyword') in ('bit', 'logic') else None
                target = n.get('refDTypep') or n.get('subDTypep') or n.get('dtypep')
                if target in nodes:
                    subwidth = width(nodes[target], seen)
                    if n.get('type') == 'UNPACKARRAYDTYPE': return None
                    if n.get('type') == 'PACKARRAYDTYPE':
                        left, right = bounds(n['rangep'][0])
                        return (abs(left-right)+1)*subwidth if subwidth else None
                    return subwidth
                return None
            contexts = {}
            instances_count = 0
            def instance(mod, path, parent, at, ancestors=()):
                nonlocal instances_count
                if mod['addr'] in ancestors: raise ValueError('Recursive elaborated hierarchy cannot be indexed')
                if len(path) > 128: raise ValueError('Hierarchy exceeds 128 levels')
                iid = digest(path)[:24]
                parameters = {name(n): (n.get('valuep') or [{}])[0].get('name', '') for n in mod.get('stmtsp', []) if n.get('type') == 'VAR' and n.get('varType') in ('GPARAM','LPARAM')}
                payload = {'id': iid, 'parent': parent, 'path': path, 'name': path[-1], 'kind': mod['type'], 'definition': name(mod), 'specialization': mod['name'], 'location': loc(mod), 'instantiation': loc(at), 'parameters': parameters}
                conn.execute('insert into instances values (?,?,?,?)', (iid, parent, encode(path), encode(payload)))
                instances_count += 1
                vars_by_addr = {}
                symbol_names = {}
                pending = []
                nested = []
                def scope(n, current_path, owner):
                    kind = n.get('type')
                    if kind in ('GENBLOCK','BEGIN') and n.get('name') and not n.get('implied'):
                        current_path = [*current_path, name(n)]
                        gid = digest(current_path)[:24]
                        data = {'id': gid, 'parent': owner, 'path': current_path, 'name': current_path[-1], 'kind': 'GENERATE' if kind == 'GENBLOCK' else 'BLOCK', 'definition': '', 'location': loc(n), 'instantiation': loc(n), 'parameters': {}}
                        conn.execute('insert or ignore into instances values (?,?,?,?)', (gid, owner, encode(current_path), encode(data)))
                        owner = gid
                    if kind == 'CELL':
                        target = nodes.get(n.get('modp'))
                        if target is None: diagnostics.append(f"Unresolved cell {current_path}.{name(n)}")
                        else:
                            names = [name(n)]
                            if n.get('rangep'):
                                left, right = bounds(n['rangep'][0])
                                if abs(left-right) > 100000: raise ValueError('Instance array exceeds 100000 entries')
                                step = 1 if right >= left else -1
                                names = [f'{name(n)}[{index}]' for index in range(left, right+step, step)]
                            for cell_name in names: nested.append((target, [*current_path, cell_name], owner, n, (*ancestors, mod['addr'])))
                        # References in port connection expressions still belong to this module.
                    if kind == 'VAR':
                        sname = name(n)
                        if sname and not sname.startswith('__V'):
                            position = token_loc(n, sname)
                            sid = digest([current_path, sname, position or loc(n)])[:24]
                            data = {'id': sid, 'instance': owner, 'path': [*current_path, sname], 'name': sname, 'location': position, 'width': width(n), 'direction': n.get('direction', 'NONE'), 'kind': n.get('varType'), 'dtype': n.get('dtypeName', ''), 'tracePath': [part for segment in [*current_path, sname] for part in segment.split('.')]}
                            conn.execute('insert or ignore into symbols values (?,?,?,?)', (sid, owner, sname, encode(data)))
                            vars_by_addr[n['addr']] = sid
                            symbol_names[sid] = sname
                    if kind == 'VARREF':
                        pending.append(n)
                    if kind == 'VARXREF' and 'Hierarchical VARXREF scope resolution is not available' not in diagnostics:
                        diagnostics.append('Hierarchical VARXREF scope resolution is not available')
                    if kind in ('CLASS','FUNC','TASK'): return  # runtime lexical objects are not static HDL instances
                    for child in children(n):
                        if isinstance(child, list):
                            for sub in child:
                                if isinstance(sub, dict): scope(sub, current_path, owner)
                        elif isinstance(child, dict): scope(child, current_path, owner)
                for stmt in mod.get('stmtsp', []): scope(stmt, path, iid)
                for ref in pending:
                    sid = vars_by_addr.get(ref.get('varp'))
                    position = token_loc(ref, symbol_names.get(sid)) if sid else None
                    if sid and position:
                        conn.execute('insert into refs values (?,?,?,?,?,?,?)', (sid, position['file'], position['line'], position['column'], position['endLine'], position['endColumn'], ref.get('access', 'UNKNOWN')))
                contexts[iid] = {'id': iid, 'module': mod, 'vars': vars_by_addr, 'cells': []}
                for args in nested:
                    child_id = instance(*args)
                    contexts[iid]['cells'].append((args[3], child_id))
                return iid
            root_id = instance(tops[0], [config['top']], None, tops[0])
            progress('trace', 70, '建立静态 driver/load 图')
            trace_counts = build_trace(conn, contexts, nodes, loc, token_loc, walk, digest, encode)
            snapshots = list(conn.execute('select path,hash from sources order by path'))
            build_id = digest([version, filehash(tool), filehash(binary) if binary.exists() else None, compile_args(config), environment_fingerprint(config), config['root'], snapshots])
            info = {'schema': SCHEMA, 'buildId': build_id, 'name': config.get('name', config['top']), 'manifest': config['manifest'], 'root': root_id, 'tool': version, 'command': args, 'seconds': seconds, 'diagnostics': diagnostics, 'snapshotCount': len(snapshots)}
            info.update(trace_counts)
            info['instanceCount'] = conn.execute('select count(*) from instances').fetchone()[0]
            info['symbolCount'] = conn.execute('select count(*) from symbols').fetchone()[0]
            put_meta(conn, 'build', info); put_meta(conn, 'signature', signature)
        os.replace(tempdb, dbpath)
        TRANSIENT_FILES.discard(tempdb)
    else:
        progress('cache', 72 if simulate else 92, '复用有效的设计索引')
    if simulate:
        progress('compile', 76, '编译 Verilator 仿真程序', log=str(cache / 'compile.log'))
        run = cache / 'run'; run.mkdir(exist_ok=True)
        obj = cache / 'sim'; obj.mkdir(exist_ok=True)
        simulation = config.get('simulation', {})
        harness = simulation.get('harness')
        mode = ['--cc', '--exe', '--build', '--prefix', 'Vyard_model', str((Path(config['root']) / harness).resolve())] if harness else ['--binary']
        args = [tool, *compile_args(config), *mode, '--trace-fst', '--trace-structs', '--Mdir', str(obj), '-j', '4']
        execute(args, config['root'], cache / 'compile.log', timeout=1200)
        progress('simulate', 90, '运行仿真', log=str(cache / 'simulation.log'))
        execute([str(obj / ('Vyard_model' if harness else f"V{config['top']}")), *simulation.get('args', [])], run, cache / 'simulation.log', timeout=300)
        with database(config) as conn: build_id = get_meta(conn, 'build')['buildId']
        for wave in run.glob('*.fst'):
            wave.with_suffix(wave.suffix + '.yard.json').write_text(encode({'buildId': build_id, 'waveHash': filehash(wave), 'runId': digest([build_id, time.time_ns()])}))
    progress('complete', 100, '工程已就绪')
    return project_info(config, cache_hit)

def diagnostics(config):
    """Return actionable checks that can be rendered without parsing log prose."""
    cache = Path(config['cache'])
    checks = []
    def add(key, ok, summary, detail='', path=None, severity=None):
        checks.append({'key': key, 'ok': bool(ok), 'severity': severity or ('info' if ok else 'error'),
                       'summary': summary, 'detail': detail, 'path': str(path) if path else None})
    root = Path(config['root'])
    add('python', sys.version_info >= (3, 10), f'Python {platform.python_version()}', sys.executable)
    tool = Path(config['verilator'])
    version = ''
    if tool.is_file() and os.access(tool, os.X_OK):
        try:
            version = subprocess.check_output(
                [tool, '--version'], text=True, timeout=10,
                env=dict(os.environ, LC_ALL='C', LANG='C'), stderr=subprocess.STDOUT).strip()
        except Exception as exc: add('verilator', False, 'Verilator 无法执行', str(exc), tool)
        else: add('verilator', True, version, '使用 manifest 指定的可执行文件', tool)
    else: add('verilator', False, '未找到可执行的 Verilator', '检查 manifest.verilator', tool)
    add('root', root.is_dir(), '工程根目录可用' if root.is_dir() else '工程根目录不存在', path=root)
    try:
        cache.mkdir(parents=True, exist_ok=True)
        probe = cache / '.write-probe'; probe.write_text('yard'); probe.unlink()
        writable = True
    except OSError as exc:
        writable = False; write_error = str(exc)
    add('cache', writable, '缓存目录可写' if writable else '缓存目录不可写', '' if writable else write_error, cache)
    usage = shutil.disk_usage(cache if cache.exists() else cache.parent)
    enough = usage.free >= 2 * 1024**3
    add('disk', enough, f'可用磁盘 {usage.free / 1024**3:.1f} GiB', '建议至少保留 2 GiB', cache,
        'warning' if not enough else 'info')
    dbpath = cache / 'design.sqlite'
    if dbpath.exists():
        try:
            with closing(sqlite3.connect(dbpath)) as conn:
                integrity = conn.execute('pragma quick_check').fetchone()[0]
            add('database', integrity == 'ok', '设计索引完整' if integrity == 'ok' else '设计索引损坏', integrity, dbpath)
        except sqlite3.Error as exc: add('database', False, '无法读取设计索引', str(exc), dbpath)
    else: add('database', True, '尚未建立设计索引', '首次打开时自动创建', dbpath, 'info')
    wave = config.get('waveform')
    if wave:
        path = (root / os.path.expandvars(wave)).resolve()
        add('waveform', path.is_file(), '波形文件可用' if path.is_file() else '波形文件尚不存在',
            '运行仿真或选择外部 FST/VCD/GHW' if not path.is_file() else f'{path.stat().st_size} bytes', path,
            'warning' if not path.is_file() else 'info')
    logs = [str(p) for p in (cache/'index.log', cache/'compile.log', cache/'simulation.log') if p.exists()]
    return {'ok': not any(c['severity'] == 'error' for c in checks), 'platform': platform.platform(),
            'checks': checks, 'logs': logs, 'manifest': config['manifest']}

def project_info(config, cache_hit=False):
    with database(config) as conn:
        info = get_meta(conn, 'build')
        info['cacheHit'] = cache_hit
        info['sourceChanges'] = source_changes(conn)
        info['files'] = [dict(row) for row in conn.execute('select id,path from sources order by path')]
        wave = config.get('waveform')
        info['waveform'] = str((Path(config['root']) / wave).resolve()) if wave else None
        info['adapter'] = {'frozen': bool(getattr(sys, 'frozen', False)),
                           'executable': sys.executable}
        return info

def rows(conn, table, clause='', args=()):
    return [json.loads(r[0]) for r in conn.execute(f'select payload from {table} {clause}', args)]

def wave_info(config, path):
    wave = Path(path).expanduser().resolve()
    if not wave.is_file(): raise ValueError(f'Waveform does not exist: {wave}')
    sidecar = wave.with_suffix(wave.suffix + '.yard.json')
    stamp = json.loads(sidecar.read_text()) if sidecar.exists() else None
    fingerprint = filehash(wave)
    with database(config) as conn:
        build_id = get_meta(conn, 'build')['buildId']
        status = 'unverified'
        if stamp: status = 'verified' if stamp.get('buildId') == build_id and stamp.get('waveHash') == fingerprint else 'mismatch'
    return {'path': str(wave), 'hash': fingerprint, 'runId': stamp.get('runId', fingerprint) if stamp else fingerprint, 'provenance': status, 'bytes': wave.stat().st_size}

def bind(config, signals):
    by_path = {}
    for signal in signals:
        path = signal['path']
        # TOP is Verilator's trace wrapper, only stripped in front of the actual top.
        if path[:2] == ['TOP', config['top']]: path = path[1:]
        by_path.setdefault(encode(path), []).append(signal)
    bindings = {}
    reverse = {}
    with database(config) as conn:
        for symbol in rows(conn, 'symbols'):
            candidates = by_path.get(encode(symbol['path']), [])
            method = 'exact'
            if not candidates and symbol.get('tracePath') != symbol['path']:
                candidates = by_path.get(encode(symbol.get('tracePath', symbol['path'])), [])
                method = 'verilator-pretty-name'
            compatible = [w for w in candidates if symbol['width'] is None or w.get('width') == symbol['width']]
            state = 'matched' if len(compatible) == 1 else ('ambiguous' if compatible else ('width_mismatch' if candidates else 'unmapped'))
            bindings[symbol['id']] = {'state': state, 'method': method, 'waves': compatible if compatible else candidates}
            if state == 'matched': reverse.setdefault(encode(compatible[0]['path']), []).append(symbol['id'])
    for ids in reverse.values():
        if len(ids) > 1:
            for sid in ids: bindings[sid]['state'] = 'ambiguous'
    return {'bindings': bindings, 'reverse': reverse}

def api(request):
    config = manifest(request['manifest'])
    action = request['action']
    if action == 'build': return build(config, request.get('force', False), request.get('simulate', False))
    if action == 'diagnostics': return diagnostics(config)
    if action == 'info': return project_info(config)
    if action == 'wave': return wave_info(config, request['path'])
    if action == 'bind': return bind(config, request['signals'])
    if action in ('session_load','session_save'):
        path = Path(config['cache']) / 'session.json'
        if action == 'session_save':
            tmp = path.with_suffix('.tmp'); tmp.write_text(encode(request['session'])); os.replace(tmp, path)
            return {'saved': True}
        return json.loads(path.read_text()) if path.exists() else None
    with database(config) as conn:
        if action == 'trace': return trace_query(conn, request['id'], request.get('direction', 'drivers'), request.get('depth', 4), request.get('budget', 100), request.get('controls', True))
        if action == 'parent_connection':
            symbol_row = conn.execute('select payload from symbols where id=?', (request['id'],)).fetchone()
            if not symbol_row: return None
            symbol = json.loads(symbol_row[0])
            candidates = conn.execute('''select distinct s.payload
                from statements s join edges e on e.statement=s.id
                where json_extract(s.payload,'$.kind')='PORT'
                  and json_extract(s.payload,'$.expression.child')=?
                  and json_extract(s.payload,'$.expression.port')=?
                  and (e.source=? or e.target=?)
                order by json_extract(s.payload,'$.location.file'),
                         json_extract(s.payload,'$.location.line'),
                         json_extract(s.payload,'$.location.column')''',
                (symbol['instance'], symbol['name'], symbol['id'], symbol['id'])).fetchall()
            if not candidates: return None
            statement = json.loads(candidates[0][0])
            details = statement.get('expression', {})
            connections = details.get('connections', [])
            connected = None
            if connections:
                connected_row = conn.execute('select payload from symbols where id=?', (connections[0]['symbol'],)).fetchone()
                if connected_row: connected = json.loads(connected_row[0])
            return {
                'instance': details.get('parent'), 'port': details.get('port'),
                'location': details.get('connectionLocation') or statement.get('location'),
                'symbol': connected, 'statement': statement,
            }
        if action == 'calls':
            result = [json.loads(r[0]) for r in conn.execute('select payload from calls where instance=? order by file,line,col', (request['instance'],))]
            if request.get('file'):
                result = [c for c in result if c['location']['file'] == request['file'] and c['location']['line'] == request['line'] and c['location']['column'] <= request['column'] < c['location']['endColumn']]
            return result
        if action == 'children':
            if request.get('parent') is None: return rows(conn, 'instances', 'where parent is null')
            return rows(conn, 'instances', 'where parent=?', (request['parent'],))
        if action == 'children_page':
            parent = request.get('parent')
            limit = max(1, min(int(request.get('limit', 250)), 1000))
            offset = max(0, int(request.get('offset', 0)))
            clause = 'parent is null' if parent is None else 'parent=?'
            args = () if parent is None else (parent,)
            total = conn.execute(f'select count(*) from instances where {clause}', args).fetchone()[0]
            items = rows(conn, 'instances', f'where {clause} order by path limit ? offset ?', (*args, limit, offset))
            return {'items': items, 'total': total, 'nextOffset': offset + len(items) if offset + len(items) < total else None}
        if action == 'instance':
            result = rows(conn, 'instances', 'where id=?', (request['id'],))
            return result[0] if result else None
        if action == 'file_instances': return rows(conn, 'instances', "where json_extract(payload, '$.location.file')=? and json_extract(payload, '$.kind') in ('MODULE','IFACE')", (request['file'],))
        if action == 'symbols': return rows(conn, 'symbols', 'where instance=? order by name', (request['instance'],))
        if action == 'symbols_page':
            limit = max(1, min(int(request.get('limit', 250)), 1000))
            offset = max(0, int(request.get('offset', 0)))
            total = conn.execute('select count(*) from symbols where instance=?', (request['instance'],)).fetchone()[0]
            items = rows(conn, 'symbols', 'where instance=? order by name limit ? offset ?', (request['instance'], limit, offset))
            return {'items': items, 'total': total, 'nextOffset': offset + len(items) if offset + len(items) < total else None}
        if action == 'symbol':
            result = rows(conn, 'symbols', 'where id=?', (request['id'],))
            return result[0] if result else None
        if action == 'references':
            return [dict(r) for r in conn.execute('select distinct * from refs where symbol=? order by file,line,col', (request['id'],))]
        if action == 'trackable':
            # One query per visible source file lets Monaco mark semantic HDL
            # identifiers and child instances without issuing an RPC on every
            # mouse movement.
            spans = {}
            for symbol in rows(conn, 'symbols', 'where instance=?', (request['instance'],)):
                loc = symbol.get('location')
                if loc and loc['file'] == request['file']:
                    key = (loc['line'], loc['column'], loc['endLine'], loc['endColumn'])
                    spans[key] = {**loc, 'kind': 'symbol', 'symbol': symbol['id'], 'name': symbol['name'], 'access': 'DECL'}
            for row in conn.execute('''select distinct r.line,r.col,r.endline,r.endcol,s.id,
                                              json_extract(s.payload,'$.name') as name,r.access
                                       from refs r join symbols s on r.symbol=s.id
                                       where s.instance=? and r.file=?
                                       order by r.line,r.col''', (request['instance'], request['file'])):
                key = (row['line'], row['col'], row['endline'], row['endcol'])
                spans[key] = {'file': request['file'], 'line': row['line'], 'column': row['col'],
                              'endLine': row['endline'], 'endColumn': row['endcol'],
                              'kind': 'symbol', 'symbol': row['id'], 'name': row['name'], 'access': row['access']}
            for child in rows(conn, 'instances', 'where parent=?', (request['instance'],)):
                position = child.get('instantiation')
                if position and position['file'] == request['file']:
                    key = (position['line'], position['column'], position['endLine'], position['endColumn'])
                    spans[key] = {**position, 'kind': 'instance', 'instance': child['id'],
                                  'name': child['name'], 'definition': child['definition']}
            return list(spans.values())
        if action == 'resolve':
            # Exact AST token locations, including escaped identifiers and macro expansions.
            result = []
            for s in rows(conn, 'symbols', 'where instance=?', (request['instance'],)):
                loc = s.get('location')
                if loc and loc['file'] == request['file'] and loc['line'] == request['line'] and loc['column'] <= request['column'] < loc['endColumn']:
                    result.append(s)
            for row in conn.execute('select distinct s.payload from refs r join symbols s on r.symbol=s.id where s.instance=? and r.file=? and r.line=? and r.col<=? and r.endcol>?', (request['instance'], request['file'], request['line'], request['column'], request['column'])):
                s = json.loads(row[0])
                if all(x['id'] != s['id'] for x in result): result.append(s)
            return result
        if action == 'source':
            row = conn.execute('select * from sources where id=?', (request['id'],)).fetchone()
            if not row: raise ValueError('Source is not part of this build')
            data = dict(row)
            p = Path(data['path'])
            data['changed'] = not p.is_file() or filehash(p) != data['hash']
            return data
        if action == 'search':
            q = '%' + request.get('query', '').replace('\\','\\\\').replace('%','\\%').replace('_','\\_') + '%'
            return rows(conn, 'instances', "where path like ? escape '\\' limit 200", (q,))
    raise ValueError(f'Unknown action: {action}')

def main():
    if hasattr(signal, 'SIGTERM'):
        signal.signal(signal.SIGTERM, lambda _signal, _frame: sys.exit(130))
    if len(sys.argv) > 1 and sys.argv[1] == 'serve':
        # Desktop IPC keeps this process alive. A PyInstaller one-file binary
        # takes seconds to unpack, so restarting it for every source query
        # makes otherwise small SQLite lookups feel unresponsive.
        for line in sys.stdin:
            try:
                request = json.loads(line)
                response = {'result': api(request)}
            except Exception as exc:
                response = {'error': str(exc)}
            print(encode(response), flush=True)
        return
    if len(sys.argv) > 1 and sys.argv[1] == 'rpc':
        request = json.load(sys.stdin)
        try: print(encode({'result': api(request)}))
        except Exception as exc: print(encode({'error': str(exc)})); sys.exit(1)
        return
    parser = argparse.ArgumentParser()
    parser.add_argument('action', choices=['build','info'])
    parser.add_argument('manifest')
    parser.add_argument('--force', action='store_true')
    parser.add_argument('--simulate', action='store_true')
    ns = parser.parse_args()
    result = api(vars(ns))
    print(json.dumps(result, ensure_ascii=False, indent=2))

if __name__ == '__main__': main()
