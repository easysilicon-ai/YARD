"""Instance-aware static dependencies from Verilator's elaborated AST.

Edges describe possible data/control flow, never runtime causality. Expressions
are retained; slices, dynamic indices, and call summaries are signal-granular.
"""
import json
from collections import deque


def build_trace(conn, contexts, nodes, loc, token_loc, walk, digest, encode):
    conn.executescript('''
      create table statements(id text primary key, instance text, payload text);
      create table edges(id text primary key, source text, target text, statement text, kind text);
      create index edge_source on edges(source); create index edge_target on edges(target);
      create table calls(id text primary key, instance text, file text, line integer, col integer, endcol integer, payload text);
      create index call_location on calls(instance,file,line);
    ''')
    source_lines = {r[0]: r[1].splitlines() for r in conn.execute('select id,content from sources')}
    symbols = {r[0]: json.loads(r[1]) for r in conn.execute('select id,payload from symbols')}
    count = 0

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

    for ctx in contexts.values():
        mod, mapping, iid = ctx['module'], ctx['vars'], ctx['id']
        def refs(tree, access=None):
            found = set()
            for n in walk(tree):
                if n['type'] != 'VARREF': continue  # VARXREF needs scope resolution, never reuse the local symbol
                if access and access not in n.get('access', ''): continue
                sid = mapping.get(n.get('varp'))
                if sid: found.add(sid)
            return found
        def boundaries(tree):
            issues = set()
            for n in walk(tree):
                k = n['type']
                if k == 'VARXREF': issues.add('hierarchical reference requires explicit scope resolution')
                if k in ('FUNCREF', 'TASKREF'): issues.add('call summary is conservative; use call navigation for the body')
                if k in ('SEL','ARRAYSEL'):
                    issues.add('slice/index retained; dependency is at signal granularity')
                    if refs(n.get('lsbp', []) + n.get('bitp', [])): issues.add('dynamic index: candidate bits are not resolved')
                if 'DPI' in k or 'METHOD' in k: issues.add('runtime/DPI target is unresolved')
            return sorted(issues)
        def record(node, kind, reads, writes, controls=(), details=None, issues=None):
            nonlocal count
            position = loc(node)
            owner = iid if kind == 'PORT' else next((symbols[s]['instance'] for s in sorted(writes | reads) if s in symbols), iid)
            sid = digest([iid, kind, position, count])[:24]; count += 1
            text = ''
            if position:
                lines = source_lines.get(position['file'], [])
                text = '\n'.join(lines[max(0,position['line']-1):position['endLine']])
            controls = list(controls)
            data = {'id': sid, 'instance': owner, 'kind': kind, 'location': position,
                    'text': text.strip(), 'reads': sorted(reads), 'writes': sorted(writes),
                    'controls': [{'expression': expression(t), 'branch': branch, 'symbols': sorted(refs(t))} for t, branch in controls],
                    'expression': details if details is not None else expression(node),
                    'boundaries': issues if issues is not None else boundaries(node), 'semantics': 'static-candidate'}
            conn.execute('insert into statements values (?,?,?)', (sid, owner, encode(data)))
            def edge(a, b, role):
                eid = digest([sid, a, b, role])[:24]
                conn.execute('insert or ignore into edges values (?,?,?,?,?)', (eid, a, b, sid, role))
            for target in writes:
                for source in reads or {None}: edge(source, target, 'port' if kind == 'PORT' else 'data')
                for tree, branch in controls:
                    for source in refs(tree): edge(source, target, 'control')
            # Read-only consumers (e.g. reports/calls) are visible as terminal loads.
            if not writes:
                for source in reads: edge(source, None, 'read')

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
                    if isinstance(value, list) and key not in ('exprp','condsp'): scan(value, (*controls, (cond, k.lower())))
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
                reads = refs(tree, 'RD') | refs(target, 'RD')
                writes = refs(tree, 'WR') | refs(target, 'WR')
                record(tree, 'CALL', reads, writes, controls)
            elif k in ('DISPLAY', 'STOP', 'FINISH') and refs(tree):
                record(tree, k, refs(tree), set(), controls)
            for value in tree.values():
                if isinstance(value, (dict, list)): scan(value, controls)
        scan(mod.get('stmtsp', []))

        for n in walk(mod.get('stmtsp', [])):
            if n['type'] not in ('FUNCREF', 'TASKREF'): continue
            p = token_loc(n, n.get('name')) or loc(n)
            if not p: continue
            target = nodes.get(n.get('taskp'))
            targetloc = loc(target) if target else None
            virtual = bool(target and (target.get('isVirtual') or target.get('dpiImport')))
            data = {'id': digest([iid, p, n.get('name'), 'call'])[:24], 'instance': iid,
                    'name': n.get('name'), 'kind': n['type'], 'location': p,
                    'target': targetloc, 'state': 'resolved-static' if targetloc and not virtual else 'unresolved-runtime',
                    'expression': expression(n)}
            conn.execute('insert or ignore into calls values (?,?,?,?,?,?,?)', (data['id'], iid, p['file'], p['line'], p['column'], p['endColumn'], encode(data)))
        for cell, child_id in ctx['cells']:
            child = contexts[child_id]
            for pin in cell.get('pinsp', []):
                target = child['vars'].get(pin.get('modVarp'))
                if not target: continue
                direction = symbols[target]['direction']
                expr = pin.get('exprp', [])
                parent_symbols = refs(expr)
                if direction == 'INPUT': reads, writes = parent_symbols, {target}
                elif direction == 'OUTPUT': reads, writes = {target}, parent_symbols
                else: reads = writes = parent_symbols | {target}
                issues = boundaries(expr)
                if not expr: issues.append('unconnected port')
                if direction not in ('INPUT','OUTPUT'): issues.append('ref/inout direction is conservative')
                if cell.get('rangep'): issues.append('instance array connection is conservative; packed partition is not resolved')
                connections = []
                for node in walk(expr):
                    if node.get('type') != 'VARREF': continue
                    parent_symbol = mapping.get(node.get('varp'))
                    position = token_loc(node, symbols[parent_symbol]['name'])
                    if parent_symbol and position:
                        item = {'symbol': parent_symbol, 'location': position}
                        if item not in connections: connections.append(item)
                expression_location = next((loc(node) for node in walk(expr) if loc(node)), None)
                record(pin, 'PORT', reads, writes, details={
                    'port': pin.get('name'), 'direction': direction,
                    'parent': iid, 'child': child_id,
                    'value': expression(expr), 'connections': connections,
                    'connectionLocation': connections[0]['location'] if connections else expression_location,
                }, issues=issues)
    return {'statementCount': count, 'edgeCount': conn.execute('select count(*) from edges').fetchone()[0], 'callCount': conn.execute('select count(*) from calls').fetchone()[0]}


def trace_query(conn, symbol, direction='drivers', depth=4, budget=100, controls=True):
    if direction not in ('drivers', 'loads'): raise ValueError('direction must be drivers or loads')
    depth = max(1, min(int(depth), 32)); budget = max(1, min(int(budget), 1000))
    lookup, other = ('target','source') if direction == 'drivers' else ('source','target')
    queue = deque([(symbol, 0, (symbol,))]); visited = set(); edges = []; statements = {}; found = {symbol}; truncated = False; cycles = []
    while queue:
        current, level, path = queue.popleft()
        if current in visited: continue
        visited.add(current)
        rows = conn.execute(f'select * from edges where {lookup}=? order by statement,id', (current,)).fetchall()
        for row in rows:
            item = dict(row)
            if not controls and item['kind'] == 'control': continue
            if len(edges) >= budget: truncated = True; break
            if any(e['id'] == item['id'] for e in edges): continue
            endpoint = item[other]
            item['depth'] = level + 1; item['cycle'] = endpoint in path if endpoint else False
            edges.append(item)
            if item['cycle']: cycles.append(item['id'])
            sid = item['statement']
            if sid not in statements: statements[sid] = json.loads(conn.execute('select payload from statements where id=?', (sid,)).fetchone()[0])
            if endpoint:
                found.add(endpoint)
                if not item['cycle'] and endpoint not in visited:
                    if level+1 < depth: queue.append((endpoint, level+1, (*path, endpoint)))
                    elif conn.execute(f'select 1 from edges where {lookup}=? limit 1', (endpoint,)).fetchone(): truncated = True
        if len(edges) >= budget:
            truncated = truncated or bool(queue)
            break
    symbols = {}
    for sid in found:
        row = conn.execute('select payload from symbols where id=?', (sid,)).fetchone()
        if row: symbols[sid] = json.loads(row[0])
    return {'root': symbol, 'direction': direction, 'edges': edges, 'statements': statements, 'symbols': symbols, 'cycles': cycles, 'truncated': truncated, 'depth': depth, 'budget': budget, 'semantics': 'static-candidate'}
