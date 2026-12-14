#!/usr/bin/env python3
"""Verilator semantic adapter. JSON RPC over stdio; SQLite stores source snapshots.

HDL identity comes from the elaborated AST of the simulator selected in the
manifest. Approximate AST columns are anchored back to exact source tokens.
"""
from __future__ import annotations
import argparse
from collections import OrderedDict
import tempfile
from contextlib import contextmanager, closing
try:
    import fcntl
except ImportError:
    fcntl = None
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

SCHEMA = 3
ADAPTER_VERSION = '0.3.3'
from trace_index import array_ranges, build_trace, trace_query, StatementLoader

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

_ENCODER = json.JSONEncoder(ensure_ascii=False, separators=(',', ':'))
def encode(obj):
    return _ENCODER.encode(obj)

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
    if (current in (token, '\\' + token) and line[:start].isascii()
            and not (line[:start].rstrip().endswith('.') and line[end:].lstrip().startswith('('))):
        return position

    identifier = r'A-Za-z0-9_$'
    patterns = [rf'(?<![{identifier}]){re.escape(token)}(?![{identifier}])']
    # name() strips the leading slash from escaped SystemVerilog identifiers.
    patterns.append(r'\\' + re.escape(token) + r'(?=\s)')
    matches = {}
    for pattern in patterns:
        for match in re.finditer(pattern, line):
            matches[(match.start(), match.end())] = match
    # `.clk(clk)`: Verilator anchors the connection at the pin, so the child's
    # port name is the nearest `clk` token. It names the child's port, not the
    # signal being referenced here; keep only tokens that are actual operands.
    # An implicit connection (`.clk,`) has no operand and keeps its token.
    operands = {key: m for key, m in matches.items()
                if not re.match(r'\s*\(', line[m.end():]) or not re.search(r'\.\s*$', line[:m.start()])}
    if not operands:
        return None
    matches = operands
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

def packed_shape(node, nodes):
    """Preserve the HDL coordinates even when the dump flattens the vector."""
    dtype = nodes.get(node.get('dtypep'))
    seen, ranges = set(), []
    while dtype and dtype['addr'] not in seen:
        seen.add(dtype['addr'])
        kind = dtype['type']
        if kind == 'BASICDTYPE':
            match = re.fullmatch(r'(-?\d+):(-?\d+)', dtype.get('range', ''))
            if match: ranges.append(tuple(map(int, match.groups())))
            elif dtype.get('keyword') in ('bit', 'logic') and not ranges: ranges.append((0, 0))
            return ranges, bool(dtype.get('signed'))
        if kind == 'PACKARRAYDTYPE':
            match = re.fullmatch(r'\[(-?\d+):(-?\d+)\]', dtype.get('declRange', ''))
            if not match: break
            ranges.append(tuple(map(int, match.groups())))
        elif kind not in ('UNPACKARRAYDTYPE', 'REFDTYPE', 'TYPEDEFDTYPE', 'CONSTDTYPE'):
            break
        dtype = nodes.get(dtype.get('refDTypep') or dtype.get('subDTypep'))
    return [], False

def numeric_macros(preprocessed, file_ids, source_lines):
    """Only take literal macro expansions when the whole source line agrees.

    Keep them local to each line. The same name can be redefined between uses.
    """
    found = {}
    position = re.compile(r'^`line (\d+) "([^"]+)"')
    literal = r"(?:\d*'[sS]?[hHbBoOdD][\da-fA-F_]+|\d[\d_]*)"
    macro = re.compile(r"`([a-zA-Z_$][\w$]*)")
    file_id, number = None, 0
    for line in preprocessed.splitlines():
        directive = position.match(line)
        if directive:
            number, file_id = int(directive[1]) - 1, file_ids.get(directive[2])
            continue
        number += 1
        lines = source_lines.get(file_id, ())
        if not 0 < number <= len(lines): continue
        original = lines[number - 1]
        if '`' not in original or '[' not in original: continue
        original = original.split('//', 1)[0].strip()
        parts = macro.split(original)
        if len(parts) == 1: continue
        pattern = ('(' + literal + ')').join(re.escape(part) for part in parts[::2])
        result = re.fullmatch(pattern, line.strip())
        if not result: continue
        values = dict(zip(parts[1::2], result.groups()))
        by_line = found.setdefault(file_id, {})
        if by_line.setdefault(number, values) != values:
            by_line[number] = {}  # conflicting expansions of a repeated include
    return found

def resolve_project_path(root, raw):
    expanded = raw.replace('${YARD_ROOT}', str(APP)).replace('$YARD_ROOT', str(APP))
    expanded = os.path.expandvars(expanded)
    path = (Path(root) / expanded).resolve()
    if not path.exists() and APP.name != 'yard':
        lower_root = (APP.parent / 'yard').resolve()
        try:
            rel = path.relative_to(lower_root)
            path = (APP / rel).resolve()
        except ValueError:
            pass
    return path

def _verilator_executable(path):
    if not path:
        return False
    p = Path(path)
    return p.is_file() and os.access(p, os.X_OK)

def resolve_verilator(configured, root):
    requested = Path(os.path.expandvars(configured or str(APP.parent / 'verilator/bin/verilator')))
    if not requested.is_absolute():
        requested = root / requested
    if _verilator_executable(requested):
        return str(requested.resolve())
    for env_key in ('YARD_VERILATOR', 'VERILATOR_BIN'):
        env_val = os.environ.get(env_key)
        if env_val:
            cand = Path(os.path.expandvars(env_val))
            if _verilator_executable(cand):
                return str(cand.resolve())
    for candidate in (
        APP.parent / 'verilator/bin/verilator',
        APP.parent / 'YASimulator/bin/verilator',
        APP.parent / 'yas/bin/verilator',
        APP.parent / 'yvs/bin/verilator',
    ):
        if _verilator_executable(candidate):
            return str(candidate.resolve())
    found = shutil.which('verilator')
    if found:
        return str(Path(found).resolve())
    return str(requested.resolve())

def _discover_waveform(cache_dir):
    for folder in (cache_dir / 'run', cache_dir):
        if not folder.is_dir():
            continue
        for ext in ('*.fst', '*.vcd', '*.ghw'):
            found = sorted(folder.glob(ext))
            if found:
                return str(found[0].resolve())
    return None

def manifest(path):
    p = Path(path).expanduser().resolve()
    if p.is_dir() and (p / 'design.sqlite').is_file():
        p = p / 'design.sqlite'
    if p.suffix.lower() in ('.sqlite', '.db') and p.is_file():
        cache_dir = p.parent
        top_name = None
        try:
            with _open(p, query_only=True) as conn:
                row = conn.execute('select name from instances where parent is null limit 1').fetchone()
                if row:
                    top_name = row[0]
        except sqlite3.Error:
            pass
        return {
            'schema': 1,
            'manifest': str(p),
            'root': str(cache_dir),
            'cache': str(cache_dir),
            'db': str(p),
            'top': top_name or '',
            'verilator': None,
            'readonly': True,
            'waveform': _discover_waveform(cache_dir),
        }
    config = json.loads(p.read_text())
    if config.get('schema') != 1 or not config.get('top'):
        raise ValueError('Project requires schema: 1 and top')
    root = (p.parent / os.path.expandvars(config.get('root', '.'))).resolve()
    config.update(
        manifest=str(p),
        root=str(root),
        verilator=resolve_verilator(config.get('verilator'), root),
        readonly=False,
    )
    cache = Path(config.get('cache', str(p.parent / '.yard')))
    if not cache.is_absolute(): cache = p.parent / cache
    config['cache'] = str(cache.resolve())
    config['db'] = str((cache / 'design.sqlite').resolve())
    return config

_CONNECTIONS = OrderedDict()
_MAX_CONNECTIONS = 8

def _open(path, query_only=False):
    """Reuse SQLite connections inside the long-lived serve process.

    A rebuild atomically replaces design.sqlite, so the cached handle is keyed
    by inode and mtime and reopened as soon as the file identity changes."""
    stat = path.stat()
    identity = (stat.st_ino, stat.st_mtime_ns, bool(query_only))
    cached = _CONNECTIONS.get(str(path))
    if cached and cached[1] == identity:
        _CONNECTIONS.move_to_end(str(path))
        return cached[0]
    if cached:
        del _CONNECTIONS[str(path)]
        try: cached[0].close()
        except sqlite3.Error: pass
    conn = sqlite3.connect(path, timeout=30)
    conn.row_factory = sqlite3.Row
    if query_only:
        conn.execute('pragma query_only=1')
    conn.execute('pragma cache_size=-65536')
    # Each cached design or waveform can retain up to 64 MiB of SQLite pages.
    if len(_CONNECTIONS) >= _MAX_CONNECTIONS:
        _, (old, _) = _CONNECTIONS.popitem(last=False)
        old.close()
    _CONNECTIONS[str(path)] = (conn, identity)
    return conn

def close_connections():
    for conn, _ in _CONNECTIONS.values():
        try: conn.close()
        except sqlite3.Error: pass
    _CONNECTIONS.clear()

@contextmanager
def database(config):
    p = Path(config.get('db') or (Path(config['cache']) / 'design.sqlite'))
    if not p.exists(): raise ValueError('Project has no index. Build the index first.')
    conn = _open(p, query_only=True)
    with conn: yield conn

def get_meta(conn, key):
    row = conn.execute('select value from meta where key=?', (key,)).fetchone()
    return json.loads(row[0]) if row else None

def put_meta(conn, key, value):
    conn.execute('insert or replace into meta values (?,?)', (key, encode(value)))

def file_changed(path, digest_value, size=None, mtime=None):
    """Size+mtime fast path; content hash only when the stat identity moved."""
    path = Path(path)
    try: stat = path.stat()
    except OSError: return 'missing'
    if size is not None and stat.st_size == size and stat.st_mtime_ns == mtime: return None
    return None if filehash(path) == digest_value else 'changed'

def source_changes(conn):
    changes = []
    for row in conn.execute('select id,path,hash,size,mtime from sources'):
        state = file_changed(row['path'], row['hash'], row['size'], row['mtime'])
        if state: changes.append({'id': row['id'], 'path': row['path'], 'state': state})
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

def _append_env_path(env, key, entry):
    cur = env.get(key, '')
    parts = [p for p in cur.split(os.pathsep) if p]
    if entry not in parts:
        parts.append(entry)
    env[key] = os.pathsep.join(parts)

def _build_tool_env():
    env = dict(os.environ, LC_ALL='C', LANG='C')
    # Fallback for Linux machines where lz4/zlib dev headers live in a local prefix (e.g. conda)
    # rather than /usr/include.
    if sys.platform.startswith('linux') and not (Path('/usr/include/lz4.h').exists() and Path('/usr/include/zlib.h').exists()):
        prefixes = [
            os.environ.get('CONDA_PREFIX'),
            os.environ.get('_CONDA_ROOT'),
            str(Path.home() / 'miniconda3'),
            str(Path.home() / 'anaconda3'),
            str(Path.home() / '.local'),
        ]
        for raw in prefixes:
            if not raw:
                continue
            prefix = Path(raw)
            inc = prefix / 'include'
            lib = prefix / 'lib'
            if (inc / 'lz4.h').exists() and lib.is_dir():
                _append_env_path(env, 'CPLUS_INCLUDE_PATH', str(inc))
                _append_env_path(env, 'C_INCLUDE_PATH', str(inc))
                _append_env_path(env, 'LIBRARY_PATH', str(lib))
                _append_env_path(env, 'LD_LIBRARY_PATH', str(lib))
                break
    return env

def execute(args, root, logfile, timeout=300):
    env = _build_tool_env()
    start = time.monotonic()
    with open(logfile, 'w') as out:
        result = subprocess.run(args, cwd=root, env=env, stdout=out, stderr=subprocess.STDOUT, timeout=timeout)
    if result.returncode:
        tail = Path(logfile).read_text(errors='replace')[-12000:]
        raise RuntimeError(f'Command failed ({result.returncode}); {logfile}\n{tail}')
    return round(time.monotonic() - start, 4)

def build(config, force=False, simulate=False):
    dbpath = Path(config.get('db') or (Path(config['cache']) / 'design.sqlite'))
    if config.get('readonly'):
        if force or simulate:
            raise ValueError('离线只读索引不支持重新索引或编译仿真，请打开 yard.json 项目配置')
        progress('cache', 92, '打开离线设计索引（无需 Verilator）')
        progress('complete', 100, '工程已就绪')
        return project_info(config, cache_hit=True, offline=True)
    tool = config.get('verilator')
    if not _verilator_executable(tool):
        if dbpath.exists() and not force and not simulate:
            progress('cache', 92, '未检测到 Verilator，复用现有设计索引（只读模式）')
            progress('complete', 100, '工程已就绪')
            return project_info(config, cache_hit=True, offline=True)
        raise RuntimeError(
            f'未找到可执行的 Verilator：{tool}。首次建立索引或仿真需要 Verilator；若已有 design.sqlite，可直接打开该索引文件。'
        )
    cache = Path(config['cache']); cache.mkdir(parents=True, exist_ok=True)
    progress('lock', 2, '等待工程构建锁', log=str(cache / 'index.log'))
    with open(cache / 'build.lock', 'a') as lock:
        if fcntl is not None:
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
            # A crash discards design.new.sqlite, so durability pragmas only cost time here.
            conn.executescript('''
                pragma journal_mode=off; pragma synchronous=off; pragma temp_store=memory; pragma cache_size=-262144;
                create table meta(key text primary key,value text not null);
                create table sources(id text primary key,path text unique,hash text,content text,size integer,mtime integer);
                create table instances(id text primary key,parent text,path text unique,payload text,kind text,file text,definition text,name text);
                create index instance_parent on instances(parent,path);
                create index instance_file on instances(file,kind);
                create table symbols(id text primary key,instance text,name text,payload text,path text,trace_path text,width integer);
                create index symbol_instance on symbols(instance,name);
                create index symbol_name on symbols(name collate nocase);
                create table refs(symbol text,file text,line integer,col integer,endline integer,endcol integer,access text);
            ''')
            files = {}
            dependencies = [Path(config['manifest'])]
            if config.get('simulation', {}).get('harness'): dependencies.append(resolve_project_path(config['root'], config['simulation']['harness']))
            dependencies += [(Path(config['root']) / os.path.expandvars(f)).resolve() for f in config.get('filelists', [])]
            # Early-exit dumps do not emit .meta.json; no-json-ids retains full paths.
            nodes = {}
            rawfiles = set()
            for n in walk(tree):
                rawfiles.add(n.get('loc', '').rsplit(',', 1)[0])
                if n.get('addr'): nodes[n['addr']] = n
            preprocessed = (cache / 'preprocessed.sv').read_text(errors='replace')
            rawfiles.update(re.findall(r'^`line \d+ "([^"]+)"', preprocessed, re.M))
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
                stat = path.stat()
                conn.execute('insert or ignore into sources values (?,?,?,?,?,?)', (source_id, str(path), filehash(path), content, stat.st_size, stat.st_mtime_ns))
                source_lines[source_id] = content.splitlines()
            modules = [n for n in nodes.values() if n['type'] in ('MODULE', 'IFACE')]
            tops = [n for n in modules if n.get('name') == config['top']]
            if len(tops) != 1: raise ValueError(f"Expected one elaborated top {config['top']}; got {len(tops)}")
            diagnostics = []
            file_ids = {raw: digest(path)[:20] for raw, path in files.items()}
            for fid, macros in numeric_macros(preprocessed, file_ids, source_lines).items():
                put_meta(conn, 'source_macros:' + fid, macros)
            del preprocessed
            location_pattern = re.compile(r'(.+),(\d+):(\d+),(\d+):(\d+)')
            def loc(n):
                match = location_pattern.fullmatch(n.get('loc', ''))
                if not match or match[1] not in file_ids: return None
                return {'file': file_ids[match[1]], 'line': int(match[2]), 'column': int(match[3]), 'endLine': int(match[4]), 'endColumn': int(match[5])}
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
            module_templates = {}
            symbol_info = {}
            pending_rows = {'instances': [], 'symbols': [], 'refs': []}
            def flush_rows(force=False):
                if force or sum(map(len, pending_rows.values())) > 20000:
                    conn.executemany('insert or ignore into instances values (?,?,?,?,?,?,?,?)', pending_rows['instances'])
                    conn.executemany('insert or ignore into symbols values (?,?,?,?,?,?,?)', pending_rows['symbols'])
                    conn.executemany('insert into refs values (?,?,?,?,?,?,?)', pending_rows['refs'])
                    for rows in pending_rows.values(): rows.clear()
            def module_template(mod):
                """Walk a module AST once; every instance of it replays the result."""
                cached = module_templates.get(mod['addr'])
                if cached is not None: return cached
                scopes, variables, cells, varrefs = [], [], [], []
                flags = {'xref': False}
                def scope(n, rel, owner_rel):
                    kind = n.get('type')
                    if kind in ('GENBLOCK','BEGIN') and n.get('name') and not n.get('implied'):
                        rel = (*rel, name(n))
                        scopes.append((rel, owner_rel, 'GENERATE' if kind == 'GENBLOCK' else 'BLOCK', loc(n)))
                        owner_rel = rel
                    if kind == 'CELL':
                        target = nodes.get(n.get('modp'))
                        names = [name(n)]
                        if target is not None and n.get('rangep'):
                            left, right = bounds(n['rangep'][0])
                            if abs(left-right) > 100000: raise ValueError('Instance array exceeds 100000 entries')
                            step = 1 if right >= left else -1
                            names = [f'{name(n)}[{index}]' for index in range(left, right+step, step)]
                        cells.append((n, rel, owner_rel, target, names))
                        # References in port connection expressions still belong to this module.
                    if kind == 'VAR':
                        sname = name(n)
                        if sname and not sname.startswith('__V'):
                            packed, signed = packed_shape(n, nodes)
                            variables.append({'addr': n['addr'], 'rel': rel, 'owner': owner_rel, 'name': sname,
                                              'packedRanges': packed, 'signed': signed,
                                              'location': token_loc(n, sname), 'fallback': loc(n), 'width': width(n),
                                              'direction': n.get('direction', 'NONE'), 'kind': n.get('varType'),
                                              'dtype': n.get('dtypeName', ''), 'arrayRanges': array_ranges(n, nodes)})
                    if kind == 'VARREF': varrefs.append(n)
                    if kind == 'VARXREF': flags['xref'] = True
                    if kind in ('CLASS','FUNC','TASK'): return  # runtime lexical objects are not static HDL instances
                    for child in children(n):
                        if isinstance(child, list):
                            for sub in child:
                                if isinstance(sub, dict): scope(sub, rel, owner_rel)
                        elif isinstance(child, dict): scope(child, rel, owner_rel)
                for stmt in mod.get('stmtsp', []): scope(stmt, (), ())
                index = {}
                for i, v in enumerate(variables): index[v['addr']] = i
                references = []
                for ref in varrefs:
                    i = index.get(ref.get('varp'))
                    if i is None: continue
                    position = token_loc(ref, variables[i]['name'])
                    if position:
                        references.append((i, position['file'], position['line'], position['column'], position['endLine'], position['endColumn'], ref.get('access', 'UNKNOWN')))
                parameters = {name(n): (n.get('valuep') or [{}])[0].get('name', '') for n in mod.get('stmtsp', []) if n.get('type') == 'VAR' and n.get('varType') in ('GPARAM','LPARAM')}
                cached = module_templates[mod['addr']] = {
                    'scopes': scopes, 'variables': variables, 'cells': cells, 'refs': references, 'xref': flags['xref'],
                    'parameters': parameters, 'location': loc(mod), 'names': {v['addr']: v['name'] for v in variables}}
                return cached
            instances_count = 0
            def instance(mod, path, parent, at, ancestors=()):
                nonlocal instances_count
                if mod['addr'] in ancestors: raise ValueError('Recursive elaborated hierarchy cannot be indexed')
                if len(path) > 128: raise ValueError('Hierarchy exceeds 128 levels')
                if instances_count % 2000 == 0: progress('index', 52 + min(17, instances_count // 2000), f'建立实例、符号与源码索引 {instances_count}')
                template = module_template(mod)
                iid = digest(path)[:24]
                location = template['location']
                payload = {'id': iid, 'parent': parent, 'path': path, 'name': path[-1], 'kind': mod['type'], 'definition': name(mod), 'specialization': mod['name'], 'location': location, 'instantiation': loc(at), 'parameters': template['parameters']}
                pending_rows['instances'].append((iid, parent, encode(path), encode(payload), mod['type'], location['file'] if location else None, name(mod), path[-1]))
                instances_count += 1
                owners = {(): iid}
                for rel, owner_rel, kind, position in template['scopes']:
                    current_path = [*path, *rel]
                    gid = digest(current_path)[:24]
                    owners[rel] = gid
                    data = {'id': gid, 'parent': owners[owner_rel], 'path': current_path, 'name': current_path[-1], 'kind': kind, 'definition': '', 'location': position, 'instantiation': position, 'parameters': {}}
                    pending_rows['instances'].append((gid, owners[owner_rel], encode(current_path), encode(data), kind, None, '', current_path[-1]))
                vars_by_addr = {}
                sids = []
                for v in template['variables']:
                    current_path = [*path, *v['rel']]
                    owner = owners[v['owner']]
                    full = [*current_path, v['name']]
                    sid = digest([current_path, v['name'], v['location'] or v['fallback']])[:24]
                    trace_path = [part for segment in full for part in segment.split('.')]
                    data = {'id': sid, 'instance': owner, 'path': full, 'name': v['name'], 'location': v['location'], 'width': v['width'], 'direction': v['direction'], 'kind': v['kind'], 'dtype': v['dtype'], 'tracePath': trace_path}
                    if v['arrayRanges']: data['arrayRanges'] = v['arrayRanges']
                    if v['packedRanges']: data['packedRanges'] = v['packedRanges']
                    if v['signed']: data['signed'] = True
                    if sid not in symbol_info:
                        symbol_info[sid] = (owner,)
                        pending_rows['symbols'].append((sid, owner, v['name'], encode(data), encode(full), encode(trace_path), v['width']))
                    vars_by_addr[v['addr']] = sid
                    sids.append(sid)
                for i, *position in template['refs']:
                    pending_rows['refs'].append((sids[i], *position))
                if template['xref'] and 'Hierarchical VARXREF scope resolution is not available' not in diagnostics:
                    diagnostics.append('Hierarchical VARXREF scope resolution is not available')
                contexts[iid] = {'id': iid, 'module': mod, 'vars': vars_by_addr, 'names': template['names'], 'cells': []}
                nested = []
                for cell, rel, owner_rel, target, names in template['cells']:
                    current_path = [*path, *rel]
                    if target is None:
                        diagnostics.append(f"Unresolved cell {current_path}.{name(cell)}")
                        continue
                    for cell_name in names: nested.append((target, [*current_path, cell_name], owners[owner_rel], cell, (*ancestors, mod['addr'])))
                flush_rows()
                for args in nested:
                    child_id = instance(*args)
                    contexts[iid]['cells'].append((args[3], child_id))
                return iid
            root_id = instance(tops[0], [config['top']], None, tops[0])
            flush_rows(True)
            del module_templates
            progress('trace', 70, '建立静态 driver/load 图')
            trace_counts = build_trace(conn, contexts, nodes, loc, token_loc, walk, digest, encode, symbol_info, progress)
            progress('finalize', 96, '建立查询索引')
            conn.executescript('create index reference_symbol on refs(symbol); create index reference_location on refs(file,line);')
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
        mode = ['--cc', '--exe', '--build', '--prefix', 'Vyard_model', str(resolve_project_path(config['root'], harness))] if harness else ['--binary']
        args = [tool, *compile_args(config), *mode, '--trace-fst', '--trace-structs', '--Mdir', str(obj), '-j', '4']
        execute(args, config['root'], cache / 'compile.log', timeout=1200)
        progress('simulate', 90, '运行仿真', log=str(cache / 'simulation.log'))
        previous = {p: file_identity(p) for p in run.glob('*.fst') if p.is_file()}
        execute([str(obj / ('Vyard_model' if harness else f"V{config['top']}")), *simulation.get('args', [])], run, cache / 'simulation.log', timeout=300)
        with database(config) as conn: build_id = get_meta(conn, 'build')['buildId']
        run_id = digest([build_id, time.time_ns()])
        for wave in run.glob('*.fst'):
            if not wave.is_file() or previous.get(wave) == file_identity(wave):
                continue
            stamp = {'buildId': build_id, 'waveHash': wave_hash(config, wave), 'runId': run_id}
            with atomic_output(wave.with_suffix(wave.suffix + '.yard.json')) as tmp:
                tmp.write_text(encode(stamp))
    progress('complete', 100, '工程已就绪')
    return project_info(config, cache_hit)

def diagnostics(config):
    """Return actionable checks that can be rendered without parsing log prose."""
    cache = Path(config['cache'])
    dbpath = Path(config.get('db') or (cache / 'design.sqlite'))
    checks = []
    def add(key, ok, summary, detail='', path=None, severity=None):
        checks.append({'key': key, 'ok': bool(ok), 'severity': severity or ('info' if ok else 'error'),
                       'summary': summary, 'detail': detail, 'path': str(path) if path else None})
    root = Path(config['root'])
    add('python', sys.version_info >= (3, 10), f'Python {platform.python_version()}', sys.executable)
    tool_raw = config.get('verilator')
    tool = Path(tool_raw) if tool_raw else None
    if config.get('readonly'):
        add('verilator', True, '离线索引模式（不需要 Verilator）', '仅浏览索引与波形无需仿真器', dbpath, 'info')
    elif tool and _verilator_executable(tool):
        try:
            version = subprocess.check_output(
                [tool, '--version'], text=True, timeout=10,
                env=dict(os.environ, LC_ALL='C', LANG='C'), stderr=subprocess.STDOUT).strip()
        except Exception as exc:
            sev = 'warning' if dbpath.exists() else 'error'
            add('verilator', dbpath.exists(), 'Verilator 无法执行（可继续使用现有索引）' if dbpath.exists() else 'Verilator 无法执行', str(exc), tool, sev)
        else: add('verilator', True, version, '使用已解析的 Verilator 可执行文件', tool)
    elif dbpath.exists():
        add('verilator', True, '未检测到 Verilator（已复用现有设计索引）', '浏览源码、追踪与波形调试不受影响；仅重新索引/仿真需要 Verilator', tool, 'warning')
    else:
        add('verilator', False, '未找到可执行的 Verilator', '检查 manifest.verilator 或直接打开已有 design.sqlite', tool)
    add('root', root.is_dir(), '工程根目录可用' if root.is_dir() else '工程根目录不存在', path=root)
    try:
        cache.mkdir(parents=True, exist_ok=True)
        probe = cache / '.write-probe'; probe.write_text('yard'); probe.unlink()
        writable = True
    except OSError as exc:
        writable = False; write_error = str(exc)
    add('cache', writable or bool(config.get('readonly')), '缓存目录可写' if writable else '缓存目录只读', '' if writable else write_error, cache,
        'warning' if (not writable and config.get('readonly')) else None)
    usage = shutil.disk_usage(cache if cache.exists() else cache.parent)
    enough = usage.free >= 2 * 1024**3
    add('disk', enough, f'可用磁盘 {usage.free / 1024**3:.1f} GiB', '建议至少保留 2 GiB', cache,
        'warning' if not enough else 'info')
    if dbpath.exists():
        try:
            with closing(sqlite3.connect(dbpath)) as conn:
                integrity = conn.execute('pragma quick_check').fetchone()[0]
            add('database', integrity == 'ok', '设计索引完整' if integrity == 'ok' else '设计索引损坏', integrity, dbpath)
        except sqlite3.Error as exc: add('database', False, '无法读取设计索引', str(exc), dbpath)
    else: add('database', True, '尚未建立设计索引', '首次打开时自动创建', dbpath, 'info')
    wave = config.get('waveform')
    if wave:
        path = resolve_project_path(root, wave)
        add('waveform', path.is_file(), '波形文件可用' if path.is_file() else '波形文件尚不存在',
            '运行仿真或选择外部 FST/VCD/GHW' if not path.is_file() else f'{path.stat().st_size} bytes', path,
            'warning' if not path.is_file() else 'info')
    logs = [str(p) for p in (cache/'index.log', cache/'compile.log', cache/'simulation.log') if p.exists()]
    return {'ok': not any(c['severity'] == 'error' for c in checks), 'platform': platform.platform(),
            'checks': checks, 'logs': logs, 'manifest': config['manifest']}

def project_info(config, cache_hit=False, offline=False):
    with database(config) as conn:
        info = get_meta(conn, 'build')
        info['manifest'] = config['manifest']
        info['cacheHit'] = cache_hit
        info['offline'] = bool(offline or config.get('readonly'))
        info['canRebuild'] = not config.get('readonly') and _verilator_executable(config.get('verilator'))
        info['sourceChanges'] = source_changes(conn)
        info['files'] = [dict(row) for row in conn.execute('select id,path from sources order by path')]
        wave = config.get('waveform')
        info['waveform'] = str(resolve_project_path(config['root'], wave)) if wave else None
        info['adapter'] = {'frozen': bool(getattr(sys, 'frozen', False)),
                           'executable': sys.executable}
        return info

def rows(conn, table, clause='', args=()):
    return [json.loads(r[0]) for r in conn.execute(f'select payload from {table} {clause}', args)]

def page(conn, table, clause, args, limit, offset, order):
    limit = max(1, min(int(limit), 1000))
    offset = max(0, int(offset))
    total = conn.execute(f'select count(*) from {table} where {clause}', args).fetchone()[0]
    items = rows(conn, table, f'where {clause} order by {order} limit ? offset ?', (*args, limit, offset))
    return {'items': items, 'total': total, 'nextOffset': offset + len(items) if offset + len(items) < total else None}

def like_pattern(text, contains=True):
    """User wildcards (* ?) become LIKE wildcards; everything else is literal."""
    escaped = text.replace('\\', '\\\\').replace('%', '\\%').replace('_', '\\_').replace('*', '%').replace('?', '_')
    wildcard = '*' in text or '?' in text
    return escaped if wildcard or not contains else f'%{escaped}%'

def path_pattern(query, *, scope=False):
    """Match a dotted hierarchical query (tb.u0.cou*) against an encoded JSON path."""
    parts = [like_pattern(encode(part)[1:-1], contains=not scope) for part in query.split('.')]
    pattern = '","'.join(parts)
    # Scope components are complete names unless the user types a wildcard.
    # Scope fragments may appear anywhere along the instance path.
    return '%"' + pattern + '"%' if scope else '%' + pattern + '%'

@contextmanager
def atomic_output(path):
    # Multiple web/desktop processes may publish files into the same cache.
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix=path.name + '.', delete=False) as handle:
        tmp = Path(handle.name)
    try:
        yield tmp
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)

def file_identity(path):
    stat = path.stat()
    return [stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns]

def wave_hash(config, wave):
    """Cache hashes for large dumps, accounting for files replaced with preserved timestamps."""
    identity = file_identity(wave)
    store = Path(config['cache']) / 'wave-hashes.json'
    try: known = json.loads(store.read_text())
    except (OSError, ValueError): known = {}
    entry = known.get(str(wave))
    if entry and entry.get('identity') == identity:
        return entry['hash']
    value = filehash(wave)
    if identity != file_identity(wave):
        raise ValueError(f'Waveform changed during hashing: {wave}')
    known[str(wave)] = {'identity': identity, 'hash': value}
    try:
        Path(config['cache']).mkdir(parents=True, exist_ok=True)
        with atomic_output(store) as tmp: tmp.write_text(encode(known))
    except OSError: pass
    return value

def wave_info(config, path):
    wave = resolve_project_path(config['root'], str(Path(path).expanduser()))
    if not wave.is_file():
        # Keep working paths entered relative to the launcher directory.
        launcher_relative = Path(path).expanduser().resolve()
        if launcher_relative.is_file(): wave = launcher_relative
    if not wave.is_file(): raise ValueError(f'Waveform does not exist: {wave}')
    sidecar = wave.with_suffix(wave.suffix + '.yard.json')
    stamp = json.loads(sidecar.read_text()) if sidecar.exists() else None
    fingerprint = wave_hash(config, wave)
    with database(config) as conn:
        build_id = get_meta(conn, 'build')['buildId']
        status = 'unverified'
        if stamp: status = 'verified' if stamp.get('buildId') == build_id and stamp.get('waveHash') == fingerprint else 'mismatch'
    return {'path': str(wave), 'hash': fingerprint, 'runId': stamp.get('runId', fingerprint) if stamp else fingerprint, 'provenance': status, 'bytes': wave.stat().st_size}

def _match_bindings(config, signals):
    """Yield (symbol, state, method, [(signal, signal_json, original_path_key)]).

    Each waveform variable is JSON-encoded once; SoC dumps hold millions."""
    by_path = {}
    array_elements = {}
    index_suffix = re.compile(r'(?:\[-?\d+\])+$')
    top_prefix = ['TOP', config['top']]
    for signal in signals:
        path = signal['path']
        normalized = path[1:] if path[:2] == top_prefix else path
        original = encode(path)
        entry = (signal, None, original)
        by_path.setdefault(encode(normalized) if normalized is not path else original, []).append(entry)
        # Simulators can emit each element separately, as data.[0].[1] or data[0][1].
        if not normalized or not normalized[-1].endswith(']'): continue
        base = len(normalized)
        while base and index_suffix.fullmatch(normalized[base - 1]):
            base -= 1
        if not base: continue
        leaf = normalized[base - 1]
        attached = index_suffix.search(leaf)
        if attached is None and base == len(normalized): continue
        parts = [attached[0]] if attached else []
        parts.extend(normalized[base:])
        indices = tuple(int(i) for i in re.findall(r'-?\d+', ''.join(parts)))
        name = leaf[:attached.start()] if attached else leaf
        array_elements.setdefault(encode([*normalized[:base - 1], name]), []).append((indices, entry))
    with database(config) as conn:
        build_id = get_meta(conn, 'build')['buildId']
        def generate():
            for sid, path, trace_path, width in conn.execute('select id,path,trace_path,width from symbols'):
                candidates = by_path.get(path)
                method = 'exact'
                if not candidates and trace_path != path:
                    candidates = by_path.get(trace_path)
                    method = 'verilator-pretty-name'
                if not candidates:
                    elements = array_elements.get(path) or array_elements.get(trace_path)
                    if elements:
                        waves = [entry for _, entry in sorted(elements, key=lambda item: item[0])]
                        widths = [entry[0].get('width') for entry in waves]
                        if len({indices for indices, _ in elements}) != len(waves):
                            state = 'ambiguous'
                        elif width is not None and (None in widths or sum(widths) != width):
                            state = 'width_mismatch'
                        else:
                            state = 'matched'
                        yield sid, state, 'array-elements', waves
                        continue
                    yield sid, 'unmapped', method, []
                    continue
                compatible = [c for c in candidates if width is None or c[0].get('width') == width]
                state = 'matched' if len(compatible) == 1 else ('ambiguous' if compatible else 'width_mismatch')
                yield sid, state, method, compatible or candidates
        yield build_id
        yield from generate()

def compute_bindings(config, signals):
    """Map elaborated symbols to dumped waveform variables (exact path, then prettyName)."""
    matches = _match_bindings(config, signals)
    build_id = next(matches)
    bindings, reverse = {}, {}
    for sid, state, method, waves in matches:
        bindings[sid] = {'state': state, 'method': method, 'waves': [w[0] for w in waves]}
        if state == 'matched':
            for wave in waves: reverse.setdefault(wave[2], []).append(sid)
    for ids in reverse.values():
        if len(ids) > 1:
            for sid in ids: bindings[sid]['state'] = 'ambiguous'
    return {'bindings': bindings, 'reverse': reverse, 'buildId': build_id}

def bind(config, signals):
    result = compute_bindings(config, signals)
    return {'bindings': result['bindings'], 'reverse': result['reverse']}

def binding_path(config, build_id):
    # Legacy RPC clients omit bindingHash and share a single store. New clients
    # explicitly select a waveform, or send null while there is no active wave.
    cache = Path(config['cache'])
    if 'bindingHash' not in config:
        return cache / 'bindings.sqlite'
    return cache / ('bindings-' + digest([build_id, config['bindingHash']]) + '.sqlite')

def bind_store(config, signals, wave_hash_value=None):
    """Persist bindings next to the index; the UI fetches them per visible symbol.

    Returning every symbol's binding to the browser is O(design) JSON, which does
    not scale to SoC-sized hierarchies."""
    matches = _match_bindings(config, signals)
    build_id = next(matches)
    stored, reverse, summary, total = [], {}, {}, 0
    for sid, state, method, waves in matches:
        total += 1
        if state == 'unmapped':
            summary['unmapped'] = summary.get('unmapped', 0) + 1
            continue
        encoded = []
        for item in waves:
            if item[1] is None:
                item = (item[0], encode(item[0]), item[2])
            encoded.append(item[1])
        stored.append([sid, state, method, '[' + ','.join(encoded) + ']'])
        if state == 'matched':
            for wave in waves: reverse.setdefault(wave[2], []).append(len(stored) - 1)
    for indices in reverse.values():
        if len(indices) > 1:
            for index in indices: stored[index][1] = 'ambiguous'
    for row in stored: summary[row[1]] = summary.get(row[1], 0) + 1
    path = binding_path(config, build_id)
    with atomic_output(path) as tmp, closing(sqlite3.connect(tmp)) as conn, conn:
        conn.executescript('''pragma journal_mode=off; pragma synchronous=off;
            create table meta(key text primary key, value text);
            create table binding(symbol text primary key, state text, method text, waves text);
            create table reverse(wave text primary key, symbols text);''')
        conn.executemany('insert into binding values (?,?,?,?)', stored)
        conn.executemany('insert into reverse values (?,?)', ((wave, encode([stored[i][0] for i in indices]))
                         for wave, indices in reverse.items()))
        conn.executemany('insert into meta values (?,?)', [('buildId', build_id), ('waveHash', wave_hash_value or ''),
                                                           ('summary', encode(summary)), ('signals', str(len(signals)))])
    return {'summary': summary, 'symbols': total, 'signals': len(signals), 'buildId': build_id}

def bindings_db(config, conn):
    if 'bindingHash' in config and not config['bindingHash']: return None
    build_id = get_meta(conn, 'build')['buildId'] if 'bindingHash' in config else None
    path = binding_path(config, build_id)
    if not path.exists(): return None
    store = _open(path, query_only=True)
    meta = dict(store.execute('select key,value from meta').fetchall())
    if meta.get('buildId') != (build_id or get_meta(conn, 'build')['buildId']): return None
    if 'bindingHash' in config and meta.get('waveHash') != config['bindingHash']: return None
    return store

def attach_bindings(config, conn, symbols):
    """Add `binding` to symbol payloads when a waveform is bound to this build."""
    if not symbols: return symbols
    store = bindings_db(config, conn)
    if store is None: return symbols
    ids = [s['id'] for s in symbols]
    found = {}
    for start in range(0, len(ids), 500):
        chunk = ids[start:start+500]
        for row in store.execute(f'select symbol,state,method,waves from binding where symbol in ({",".join("?"*len(chunk))})', chunk):
            found[row[0]] = {'state': row[1], 'method': row[2], 'waves': json.loads(row[3])}
    for s in symbols: s['binding'] = found.get(s['id'], {'state': 'unmapped', 'method': 'exact', 'waves': []})
    return symbols

def signal_search(conn, query, limit=200, offset=0, with_bindings=lambda items: items):
    """Exact names first (name index), then wildcard/substring matches in name order.

    Rows were inserted in hierarchy (DFS) order, so rowid order inside one name
    lists shallow/first instances first without sorting the whole match set.

    Both phases are index-ordered, so SQLite stops after one page instead of
    sorting every match; a dotted scope first narrows to matching instances."""
    query = query.strip()
    if not query: return {'items': [], 'total': 0, 'nextOffset': None}
    limit = max(1, min(int(limit), 1000)); offset = max(0, int(offset))
    scope, _, leaf = query.rpartition('.')
    leaf = leaf or '*'
    wildcard = '*' in leaf or '?' in leaf
    scope_clause, scope_args = '', ()
    if scope:
        owners = [r[0] for r in conn.execute("select id from instances where path like ? escape '\\' limit 20001", (path_pattern(scope, scope=True),))]
        if not owners: return {'items': [], 'total': 0, 'nextOffset': None}
        if len(owners) <= 20000:
            scope_clause, scope_args = ' and instance in (select value from json_each(?))', (encode(owners),)
        else:
            scope_clause, scope_args = " and path like ? escape '\\'", (path_pattern(scope, scope=True),)
    cap = 100000
    exact_clause = 'name = ? collate nocase' + scope_clause
    exact_args = (leaf, *scope_args)
    exact_total = 0 if wildcard else conn.execute(f'select count(*) from (select 1 from symbols where {exact_clause} limit {cap})', exact_args).fetchone()[0]
    pattern = like_pattern(leaf)
    other_clause = "name like ? escape '\\'" + ('' if wildcard else ' and name <> ? collate nocase') + scope_clause
    other_args = (pattern, *(() if wildcard else (leaf,)), *scope_args)
    other_total = conn.execute(f'select count(*) from (select 1 from symbols where {other_clause} limit {cap})', other_args).fetchone()[0]
    items = []
    if offset < exact_total:
        items += rows(conn, 'symbols', f'where {exact_clause} order by name collate nocase, rowid limit ? offset ?', (*exact_args, limit, offset))
    if len(items) < limit:
        second = max(0, offset - exact_total)
        items += rows(conn, 'symbols', f'where {other_clause} order by name collate nocase, rowid limit ? offset ?', (*other_args, limit - len(items), second))
    with_bindings(items)
    owners = list({item['instance'] for item in items})
    definitions = dict(conn.execute("""
        select id,coalesce(nullif(definition,''),json_extract(payload,'$.definition'),'')
        from instances where id in (select value from json_each(?))
    """, (encode(owners),))) if owners else {}
    for item in items:
        item['definition'] = definitions.get(item['instance'], '')
    total = exact_total + other_total
    return {'items': items, 'total': total, 'truncated': exact_total >= cap or other_total >= cap,
            'nextOffset': offset + len(items) if offset + len(items) < total else None}

def api(request):
    config = manifest(request['manifest'])
    action = request['action']
    if action == 'build': return build(config, request.get('force', False), request.get('simulate', False))
    if action == 'diagnostics': return diagnostics(config)
    if action == 'info': return project_info(config)
    if action == 'wave': return wave_info(config, request['path'])
    if 'bindingHash' in request:
        config['bindingHash'] = request['bindingHash']
        if action == 'bind' and request.get('store'):
            if not request.get('waveHash'): raise ValueError('A scoped binding requires a waveform hash')
            config['bindingHash'] = request['waveHash']
    if action == 'bind':
        if request.get('store'): return bind_store(config, request['signals'], request.get('waveHash'))
        return bind(config, request['signals'])
    if action in ('session_load','session_save'):
        path = Path(config['cache']) / 'session.json'
        if action == 'session_save':
            with atomic_output(path) as tmp: tmp.write_text(encode(request['session']))
            return {'saved': True}
        return json.loads(path.read_text()) if path.exists() else None
    with database(config) as conn:
        with_bindings = lambda items: attach_bindings(config, conn, items)
        if action == 'trace':
            result = trace_query(conn, request['id'], request.get('direction', 'drivers'),
                                 request.get('depth', 4), request.get('budget', 100),
                                 request.get('controls', True), direct=request.get('direct', False),
                                 indices=request.get('indices'))
            with_bindings(list(result['symbols'].values()))
            return result
        if action == 'parent_connection':
            symbol_row = conn.execute('select payload from symbols where id=?', (request['id'],)).fetchone()
            if not symbol_row: return None
            symbol = json.loads(symbol_row[0])
            load = StatementLoader(conn)
            candidates = [load.assemble(row) for row in conn.execute('''
                select s.id,s.instance,s.template,s.payload from statements s
                where s.kind='PORT' and s.child=? and s.port=?
                  and exists(select 1 from edges e where e.statement=s.id and (e.source=? or e.target=?))''',
                (symbol['instance'], symbol['name'], symbol['id'], symbol['id']))]
            if not candidates: return None
            candidates.sort(key=lambda s: tuple((s.get('location') or {}).get(k, 0) for k in ('file', 'line', 'column')))
            statement = candidates[0]
            details = statement.get('expression', {})
            connections = details.get('connections', [])
            connected = None
            if connections:
                connected_row = conn.execute('select payload from symbols where id=?', (connections[0]['symbol'],)).fetchone()
                if connected_row: connected = with_bindings([json.loads(connected_row[0])])[0]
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
            return rows(conn, 'instances', 'where parent=? order by path', (request['parent'],))
        if action == 'children_page':
            parent = request.get('parent')
            clause = 'parent is null' if parent is None else 'parent=?'
            args = () if parent is None else (parent,)
            return page(conn, 'instances', clause, args, request.get('limit', 250), request.get('offset', 0), 'path')
        if action in ('source_context', 'source_generate_scopes'):
            # A module owns its generate scopes, even when nested in a named
            # begin block. Stop at child modules, which have their own source.
            scopes = [dict(path=json.loads(path), location=json.loads(payload)['location'])
                    for path, payload in conn.execute('''
                with recursive lexical(id, path, payload, kind) as (
                    select id, path, payload, kind from instances
                    where parent=? and kind in ('GENERATE','BLOCK')
                    union all
                    select i.id, i.path, i.payload, i.kind
                    from instances i join lexical s on i.parent=s.id
                    where i.kind in ('GENERATE','BLOCK')
                )
                select path,payload from lexical
                where kind='GENERATE' and json_extract(payload,'$.location.file')=?
            ''', (request['instance'], request['file']))]
            if action == 'source_generate_scopes': return scopes
            return {'scopes': scopes, 'macros': get_meta(conn, 'source_macros:' + request['file']) or {}}
        if action == 'instance':
            result = rows(conn, 'instances', 'where id=?', (request['id'],))
            return result[0] if result else None
        if action == 'ancestors':
            # Root-first chain in one round trip; the UI used one RPC per level.
            chain = []
            current = request['id']
            while current and len(chain) < 256:
                row = conn.execute('select payload from instances where id=?', (current,)).fetchone()
                if not row: break
                item = json.loads(row[0]); chain.append(item); current = item['parent']
            return chain[::-1]
        if action == 'file_instances': return rows(conn, 'instances', "where file=? and kind in ('MODULE','IFACE') order by path", (request['file'],))
        if action == 'symbols': return with_bindings(rows(conn, 'symbols', 'where instance=? order by name', (request['instance'],)))
        if action == 'symbols_page':
            clause, args = 'instance=?', [request['instance']]
            if request.get('filter'):
                clause += " and name like ? escape '\\'"; args.append(like_pattern(request['filter']))
            if request.get('direction') == 'ports':
                clause += " and json_extract(payload,'$.direction') in ('INPUT','OUTPUT','INOUT','REF')"
            result = page(conn, 'symbols', clause, tuple(args), request.get('limit', 250), request.get('offset', 0), 'name')
            with_bindings(result['items'])
            return result
        if action == 'symbol':
            result = with_bindings(rows(conn, 'symbols', 'where id=?', (request['id'],)))
            return result[0] if result else None
        if action == 'symbols_by_id':
            ids = list(request.get('ids', []))[:1000]
            result = rows(conn, 'symbols', f'where id in ({",".join("?"*len(ids))})', ids) if ids else []
            return with_bindings(result)
        if action == 'signal_search':
            # Design-wide signal finder: `count`, `cnt*`, `tb.u0.count`, `*.u?.data*`.
            return signal_search(conn, request.get('query', ''), request.get('limit', 200), request.get('offset', 0), with_bindings)
        if action == 'wave_lookup':
            store = bindings_db(config, conn)
            if store is None: return []
            row = store.execute('select symbols from reverse where wave=?', (encode(request['path']),)).fetchone()
            return json.loads(row[0]) if row else []
        if action == 'references':
            return [dict(r) for r in conn.execute('select distinct * from refs where symbol=? order by file,line,col', (request['id'],))]
        if action == 'trackable':
            # In both trackable and resolve, start with this instance's symbols.
            # A file-first plan scans the references of every copy of the module.
            spans = {}
            for symbol in rows(conn, 'symbols', 'where instance=?', (request['instance'],)):
                loc = symbol.get('location')
                if loc and loc['file'] == request['file']:
                    key = (loc['line'], loc['column'], loc['endLine'], loc['endColumn'])
                    spans[key] = {**loc, 'kind': 'symbol', 'symbol': symbol['id'], 'name': symbol['name'], 'access': 'DECL'}
            for row in conn.execute('''select distinct r.line,r.col,r.endline,r.endcol,s.id,s.name,r.access
                                       from symbols s cross join refs r indexed by reference_symbol on r.symbol=s.id
                                       where s.instance=? and r.file=?
                                       order by r.line,r.col''', (request['instance'], request['file'])):
                key = (row['line'], row['col'], row['endline'], row['endcol'])
                spans[key] = {'file': request['file'], 'line': row['line'], 'column': row['col'],
                              'endLine': row['endline'], 'endColumn': row['endcol'],
                              'kind': 'symbol', 'symbol': row['id'], 'name': row['name'], 'access': row['access']}
            # Generated siblings can have thousands of copies at the same
            # source token. Keep the original (parent,path) traversal order.
            children = conn.execute('''
                with tokens as (
                    select max(path) as last_path, min(path) as first_path, json_extract(payload,'$.instantiation') as pos
                    from instances where parent=? group by pos
                )
                select i.id,i.name,i.definition,t.pos from tokens t
                join instances i on i.path=t.last_path order by t.first_path
            ''', (request['instance'],))
            for child in children:
                position = json.loads(child['pos']) if child['pos'] else None
                if position and position['file'] == request['file']:
                    key = (position['line'], position['column'], position['endLine'], position['endColumn'])
                    spans[key] = {**position, 'kind': 'instance', 'instance': child['id'],
                                  'name': child['name'], 'definition': child['definition']}
            # A generated local has one source token but a separate symbol in
            # each elaborated branch. Keep identities distinct for navigation.
            if request.get('locals'):
                local_rows = conn.execute('''
                    with recursive lexical(id,path) as (
                        select id,path from instances where parent=? and kind in ('GENERATE','BLOCK')
                        union all
                        select i.id,i.path from instances i join lexical l on i.parent=l.id
                        where i.kind in ('GENERATE','BLOCK')
                    )
                    select l.path,s.id,s.name,json_extract(s.payload,'$.location') loc,
                           r.line,r.col,r.endline,r.endcol,r.access
                    from lexical l cross join symbols s on s.instance=l.id
                    left join refs r indexed by reference_symbol on r.symbol=s.id and r.file=?
                    order by s.rowid,r.line,r.rowid
                ''', (request['instance'], request['file']))
                local_spans = {}
                for row in local_rows:
                    loc = json.loads(row['loc']) if row['loc'] else None
                    positions = []
                    if loc and loc['file'] == request['file']:
                        positions.append((loc, 'DECL'))
                    if row['line']:
                        positions.append((dict(file=request['file'], line=row['line'], column=row['col'],
                                               endLine=row['endline'], endColumn=row['endcol']), row['access']))
                    for pos, access in positions:
                        key = (pos['line'], pos['column'], pos['endLine'], pos['endColumn'])
                        item = local_spans.setdefault(key, {**pos, 'kind': 'symbol', 'name': row['name'],
                                                           'access': access, 'branches': {}})
                        item['branches'][row['id']] = json.loads(row['path'])
                for key, item in local_spans.items():
                    if key not in spans or spans[key]['kind'] == 'instance':
                        spans[key] = item
            return list(spans.values())
        if action == 'resolve':
            # Exact AST token locations, including escaped identifiers and macro expansions.
            result = []
            for s in rows(conn, 'symbols', 'where instance=?', (request['instance'],)):
                loc = s.get('location')
                if loc and loc['file'] == request['file'] and loc['line'] == request['line'] and loc['column'] <= request['column'] < loc['endColumn']:
                    result.append(s)
            for row in conn.execute('select distinct s.payload from symbols s cross join refs r indexed by reference_symbol on r.symbol=s.id where s.instance=? and r.file=? and r.line=? and r.col<=? and r.endcol>?', (request['instance'], request['file'], request['line'], request['column'], request['column'])):
                s = json.loads(row[0])
                if all(x['id'] != s['id'] for x in result): result.append(s)
            return with_bindings(result)
        if action == 'source':
            fields = 'id,path,hash,size,mtime' if request.get('metadataOnly') else '*'
            row = conn.execute(f'select {fields} from sources where id=?', (request['id'],)).fetchone()
            if not row: raise ValueError('Source is not part of this build')
            data = dict(row)
            data['changed'] = bool(file_changed(data['path'], data['hash'], data.pop('size'), data.pop('mtime')))
            return data
        if action == 'search':
            q = request.get('query', '')
            pattern = path_pattern(q) if '.' in q else like_pattern(q)
            return rows(conn, 'instances', "where path like ? escape '\\' order by length(path), path limit 200", (pattern,))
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
