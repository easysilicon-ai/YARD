"""Instance-aware static dependencies from Verilator's elaborated AST.

Edges describe possible data/control flow, never runtime causality. Expressions
are retained; slices, dynamic indices, and call summaries are signal-granular.

Large designs instantiate the same elaborated module many times. The AST of a
module is therefore analysed once into a template (statement shapes expressed
in VAR node addresses); each instance only remaps addresses to its symbol ids.
Constant statement payloads (source text, expression trees, boundaries) are
stored once per template instead of once per instance.
"""
import hashlib
import json
from collections import deque

FLUSH_ROWS = 20000


def _hid(text):
    return hashlib.sha1(text.encode()).hexdigest()[:24]


def build_trace(conn, contexts, nodes, loc, token_loc, walk, digest, encode, symbol_info, progress=None):
    conn.executescript('''
      create table stmt_templates(id integer primary key, payload text);
      create table statements(id text primary key, instance text, template integer, kind text, child text, port text, payload text);
      create index statement_port on statements(child, port);
      create table edges(source text, target text, statement text, kind text);
      create index edge_source on edges(source); create index edge_target on edges(target);
      create index edge_statement on edges(statement);
      create table calls(id text primary key, instance text, file text, line integer, col integer, endcol integer, payload text);
      create index call_location on calls(instance,file,line);
    ''')
    source_lines = {r[0]: r[1].splitlines() for r in conn.execute('select id,content from sources')}
    template_rows, statement_rows, edge_rows, call_rows = [], [], [], []
    counters = {'template': 0, 'statement': 0, 'edges': 0}

    def flush(force=False):
        if force or len(statement_rows) + len(edge_rows) > FLUSH_ROWS:
            conn.executemany('insert into stmt_templates values (?,?)', template_rows)
            conn.executemany('insert into statements values (?,?,?,?,?,?,?)', statement_rows)
            conn.executemany('insert into edges values (?,?,?,?)', edge_rows)
            conn.executemany('insert or ignore into calls values (?,?,?,?,?,?,?)', call_rows)
            for rows in (template_rows, statement_rows, edge_rows, call_rows): rows.clear()

    def expression(tree):
        budget = [100]
        def convert(n):
            if isinstance(n, list): return [convert(x) for x in n if isinstance(x, dict)]
            if not isinstance(n, dict): return None
            budget[0] -= 1
            if budget[0] < 0: return {'kind': 'TRUNCATED'}
            result = {'kind': n.get('type'), 'name': n.get('name', '')}
            for k, v in n.items():
                if isinstance(v, list) and v: result[k] = convert(v)
            if 'widthConst' in n: result['width'] = n['widthConst']
            return result
        return convert(tree)

    def text_of(position):
        if not position: return ''
        lines = source_lines.get(position['file'], [])
        return '\n'.join(lines[max(0, position['line']-1):position['endLine']]).strip()

    def new_template(payload):
        counters['template'] += 1
        template_rows.append((counters['template'], encode(payload)))
        return counters['template']

    module_templates = {}
    cell_templates = {}

    def analyser(var_addrs):
        def refs(tree, access=None):
            found = set()
            for n in walk(tree):
                if n['type'] != 'VARREF': continue  # VARXREF needs scope resolution, never reuse the local symbol
                if access and access not in n.get('access', ''): continue
                addr = n.get('varp')
                if addr in var_addrs: found.add(addr)
            return found
        def boundaries(tree):
            issues = set()
            for n in walk(tree):
                k = n['type']
                if k == 'VARXREF': issues.add('hierarchical reference requires explicit scope resolution')
                if k in ('FUNCREF', 'TASKREF'): issues.add('call summary is conservative; use call navigation for the body')
                if k in ('SEL', 'ARRAYSEL'):
                    issues.add('slice/index retained; dependency is at signal granularity')
                    if refs(n.get('lsbp', []) + n.get('bitp', [])): issues.add('dynamic index: candidate bits are not resolved')
                if 'DPI' in k or 'METHOD' in k: issues.add('runtime/DPI target is unresolved')
            return sorted(issues)
        return refs, boundaries

    def module_template(ctx):
        mod = ctx['module']
        cached = module_templates.get(mod['addr'])
        if cached is not None: return cached
        var_addrs = frozenset(ctx['vars'])
        refs, boundaries = analyser(var_addrs)
        statements = []

        def record(node, kind, reads, writes, controls=()):
            position = loc(node)
            controls = list(controls)
            tid = new_template({
                'kind': kind, 'location': position, 'text': text_of(position),
                'expression': expression(node), 'boundaries': boundaries(node),
                'controls': [{'expression': expression(t), 'branch': branch} for t, branch in controls],
                'semantics': 'static-candidate'})
            statements.append((tid, kind, tuple(sorted(reads)), tuple(sorted(writes)),
                               tuple(tuple(sorted(refs(t))) for t, _ in controls)))

        def scan(tree, controls=()):
            if isinstance(tree, list):
                for n in tree: scan(n, controls)
                return
            if not isinstance(tree, dict): return
            k = tree.get('type', '')
            if k in ('CELL', 'CLASS', 'FUNC', 'TASK'): return
            if k == 'IF':
                cond = tree.get('condp', [])
                scan(tree.get('thensp', []), (*controls, (cond, 'true')))
                scan(tree.get('elsesp', []), (*controls, (cond, 'false')))
                return
            if k in ('CASE', 'CASEITEM'):
                cond = tree.get('exprp', []) or tree.get('condsp', [])
                for key, value in tree.items():
                    if isinstance(value, list) and key not in ('exprp', 'condsp'): scan(value, (*controls, (cond, k.lower())))
                return
            if k in ('ALWAYS', 'ALWAYSPOST', 'ALWAYSPUBLIC', 'EVENTCONTROL'):
                sensitivity = tree.get('sentreep', [])
                controls = (*controls, (sensitivity, 'event')) if sensitivity else controls
            if k in ('LOOP', 'WHILE'):
                # Preserve loop tests as conservative control dependencies.
                tests = [n for n in walk(tree) if n['type'] == 'LOOPTEST']
                if tests: controls = (*controls, (tests, 'loop'))
            if k.startswith('ASSIGN') and 'lhsp' in tree:
                reads = refs(tree.get('rhsp', [])) | refs(tree.get('lhsp', []), 'RD')
                writes = refs(tree.get('lhsp', []), 'WR')
                # Include globals read by statically resolved function bodies.
                for call in walk(tree.get('rhsp', [])):
                    if call['type'] == 'FUNCREF': reads |= refs(nodes.get(call.get('taskp'), {}), 'RD')
                record(tree, k, reads, writes, controls)
            elif k == 'TASKREF':
                target = nodes.get(tree.get('taskp'), {})
                record(tree, 'CALL', refs(tree, 'RD') | refs(target, 'RD'), refs(tree, 'WR') | refs(target, 'WR'), controls)
            elif k in ('DISPLAY', 'STOP', 'FINISH') and refs(tree):
                record(tree, k, refs(tree), set(), controls)
            for value in tree.values():
                if isinstance(value, (dict, list)): scan(value, controls)
        scan(mod.get('stmtsp', []))

        calls = []
        for n in walk(mod.get('stmtsp', [])):
            if n['type'] not in ('FUNCREF', 'TASKREF'): continue
            p = token_loc(n, n.get('name')) or loc(n)
            if not p: continue
            target = nodes.get(n.get('taskp'))
            targetloc = loc(target) if target else None
            virtual = bool(target and (target.get('isVirtual') or target.get('dpiImport')))
            calls.append({'name': n.get('name'), 'kind': n['type'], 'location': p, 'target': targetloc,
                          'state': 'resolved-static' if targetloc and not virtual else 'unresolved-runtime',
                          'expression': encode(expression(n))})
        template = {'statements': statements, 'calls': calls, 'refs': refs, 'boundaries': boundaries}
        module_templates[mod['addr']] = template
        return template

    def cell_template(cell, ctx, template):
        cached = cell_templates.get(cell['addr'])
        if cached is not None: return cached
        refs, boundaries = template['refs'], template['boundaries']
        names = ctx['names']
        pins = []
        for pin in cell.get('pinsp', []):
            target = pin.get('modVarp')
            if not target: continue
            direction = nodes.get(target, {}).get('direction', 'NONE')
            expr = pin.get('exprp', [])
            issues = boundaries(expr)
            if not expr: issues.append('unconnected port')
            if direction not in ('INPUT', 'OUTPUT'): issues.append('ref/inout direction is conservative')
            if cell.get('rangep'): issues.append('instance array connection is conservative; packed partition is not resolved')
            connections = []
            for node in walk(expr):
                if node.get('type') != 'VARREF' or node.get('varp') not in names: continue
                position = token_loc(node, names[node['varp']])
                if position and all(c[0] != node['varp'] or c[1] != position for c in connections):
                    connections.append((node['varp'], position))
            expression_location = next((loc(node) for node in walk(expr) if loc(node)), None)
            position = loc(pin)
            tid = new_template({
                'kind': 'PORT', 'location': position, 'text': text_of(position),
                'expression': {'port': pin.get('name'), 'direction': direction, 'value': expression(expr),
                               'connectionLocation': connections[0][1] if connections else expression_location},
                'boundaries': issues, 'controls': [], 'semantics': 'static-candidate'})
            pins.append((tid, pin.get('name'), target, direction, tuple(sorted(refs(expr))), tuple(connections)))
        cell_templates[cell['addr']] = pins
        return pins

    def emit(iid, owner, tid, kind, reads, writes, controls, child=None, port=None, extra=None):
        counters['statement'] += 1
        sid = _hid(f"{iid}|{kind}|{counters['statement']}")
        payload = {'reads': sorted(reads), 'writes': sorted(writes), 'controls': [sorted(c) for c in controls]}
        if extra: payload['port'] = extra
        statement_rows.append((sid, owner, tid, kind, child, port, encode(payload)))
        seen = set()
        def edge(a, b, role):
            key = (a, b, role)
            if key in seen: return
            seen.add(key)
            edge_rows.append((a, b, sid, role))
        role = 'port' if kind == 'PORT' else 'data'
        for target in writes:
            for source in reads or (None,): edge(source, target, role)
            for group in controls:
                for source in group: edge(source, target, 'control')
        # Read-only consumers (e.g. reports/calls) are visible as terminal loads.
        if not writes:
            for source in reads: edge(source, None, 'read')
        counters['edges'] += len(seen)

    total = max(1, len(contexts))
    for done, ctx in enumerate(contexts.values()):
        if progress and done % 2000 == 0: progress('trace', 70 + int(25 * done / total), f'建立静态 driver/load 图 {done}/{total}')
        iid, mapping = ctx['id'], ctx['vars']
        template = module_template(ctx)
        for tid, kind, reads, writes, controls in template['statements']:
            r = {mapping[a] for a in reads}
            w = {mapping[a] for a in writes}
            owner = next((symbol_info[s][0] for s in sorted(w | r) if s in symbol_info), iid)
            emit(iid, owner, tid, kind, r, w, [{mapping[a] for a in c} for c in controls])
        for call in template['calls']:
            p = call['location']
            data = {'id': digest([iid, p, call['name'], 'call'])[:24], 'instance': iid, **call}
            data['expression'] = json.loads(call['expression'])
            call_rows.append((data['id'], iid, p['file'], p['line'], p['column'], p['endColumn'], encode(data)))
        for cell, child_id in ctx['cells']:
            child = contexts[child_id]
            for tid, port, target_addr, direction, parent_addrs, connections in cell_template(cell, ctx, template):
                target = child['vars'].get(target_addr)
                if not target: continue
                parent_symbols = {mapping[a] for a in parent_addrs}
                if direction == 'INPUT': reads, writes = parent_symbols, {target}
                elif direction == 'OUTPUT': reads, writes = {target}, parent_symbols
                else: reads = writes = parent_symbols | {target}
                extra = {'parent': iid, 'child': child_id,
                         'connections': [{'symbol': mapping[a], 'location': p} for a, p in connections]}
                emit(iid, iid, tid, 'PORT', reads, writes, (), child_id, port, extra)
        flush()
    flush(True)
    return {'statementCount': counters['statement'], 'edgeCount': counters['edges'],
            'callCount': conn.execute('select count(*) from calls').fetchone()[0],
            'statementTemplates': counters['template']}


class StatementLoader:
    """Joins per-instance statement rows with their shared template payload."""
    def __init__(self, conn):
        self.conn = conn
        self.templates = {}

    def template(self, tid):
        value = self.templates.get(tid)
        if value is None:
            row = self.conn.execute('select payload from stmt_templates where id=?', (tid,)).fetchone()
            value = self.templates[tid] = json.loads(row[0]) if row else {}
        return value

    def __call__(self, sid):
        row = self.conn.execute('select id,instance,template,payload from statements where id=?', (sid,)).fetchone()
        if not row: return None
        return self.assemble(row)

    def assemble(self, row):
        tpl = self.template(row[2])
        dynamic = json.loads(row[3])
        expression = tpl.get('expression')
        if 'port' in dynamic: expression = {**expression, **dynamic['port']}
        controls = [{**c, 'symbols': symbols} for c, symbols in zip(tpl.get('controls', []), dynamic.get('controls', []))]
        return {'id': row[0], 'instance': row[1], 'kind': tpl.get('kind'), 'location': tpl.get('location'),
                'text': tpl.get('text', ''), 'reads': dynamic['reads'], 'writes': dynamic['writes'],
                'controls': controls, 'expression': expression, 'boundaries': tpl.get('boundaries', []),
                'semantics': 'static-candidate'}


def trace_query(conn, symbol, direction='drivers', depth=4, budget=100, controls=True):
    if direction not in ('drivers', 'loads'): raise ValueError('direction must be drivers or loads')
    depth = max(1, min(int(depth), 32)); budget = max(1, min(int(budget), 1000))
    lookup, other = ('target', 'source') if direction == 'drivers' else ('source', 'target')
    load = StatementLoader(conn)
    queue = deque([(symbol, 0, (symbol,))]); visited = set(); edges = []; edge_ids = set()
    statements = {}; found = {symbol}; truncated = False; cycles = []
    while queue:
        current, level, path = queue.popleft()
        if current in visited: continue
        visited.add(current)
        rows = conn.execute(f'select rowid as id,source,target,statement,kind from edges where {lookup}=? order by statement,rowid', (current,)).fetchall()
        for row in rows:
            item = dict(row)
            if not controls and item['kind'] == 'control': continue
            if len(edges) >= budget: truncated = True; break
            if item['id'] in edge_ids: continue
            edge_ids.add(item['id'])
            endpoint = item[other]
            item['depth'] = level + 1; item['cycle'] = endpoint in path if endpoint else False
            edges.append(item)
            if item['cycle']: cycles.append(item['id'])
            sid = item['statement']
            if sid not in statements: statements[sid] = load(sid)
            if endpoint:
                found.add(endpoint)
                if not item['cycle'] and endpoint not in visited:
                    if level+1 < depth: queue.append((endpoint, level+1, (*path, endpoint)))
                    elif conn.execute(f'select 1 from edges where {lookup}=? limit 1', (endpoint,)).fetchone(): truncated = True
        if len(edges) >= budget:
            truncated = truncated or bool(queue)
            break
    symbols = {}
    found = list(found)
    for start in range(0, len(found), 500):
        chunk = found[start:start+500]
        for row in conn.execute(f'select id,payload from symbols where id in ({",".join("?"*len(chunk))})', chunk):
            symbols[row[0]] = json.loads(row[1])
    return {'root': symbol, 'direction': direction, 'edges': edges, 'statements': statements, 'symbols': symbols, 'cycles': cycles, 'truncated': truncated, 'depth': depth, 'budget': budget, 'semantics': 'static-candidate'}
