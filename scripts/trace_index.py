"""Instance-aware static dependencies from Verilator's elaborated AST.

Edges describe possible data/control flow, never runtime causality. Expressions
are retained. Driver and load tracing can filter fixed unpacked array accesses.

Large designs instantiate the same elaborated module many times. The AST of a
module is therefore analysed once into a template (statement shapes expressed
in VAR node addresses); each instance only remaps addresses to its symbol ids.
Constant statement payloads (source text, expression trees, boundaries) are
stored once per template instead of once per instance.
"""
import hashlib
import json
import re
from collections import deque

FLUSH_ROWS = 20000


def _hid(text):
    return hashlib.sha1(text.encode()).hexdigest()[:24]


def array_ranges(node, nodes):
    """Return the declared bounds of each leading fixed unpacked dimension."""
    dtype = nodes.get(node.get('dtypep'), {})
    ranges, seen = [], set()
    while dtype and dtype.get('addr') not in seen:
        seen.add(dtype.get('addr'))
        kind = dtype.get('type')
        if kind == 'UNPACKARRAYDTYPE':
            match = re.fullmatch(r'\[(-?\d+):(-?\d+)\]', dtype.get('declRange', ''))
            if not match: break
            ranges.append(tuple(map(int, match.groups())))
        elif kind not in ('REFDTYPE', 'CONSTDTYPE', 'TYPEDEFDTYPE'):
            break
        dtype = nodes.get(dtype.get('refDTypep') or dtype.get('subDTypep'), {})
    return ranges


def constant_index(node):
    # Verilator normalizes ARRAYSEL indices by subtracting the declared low bound.
    kind = node.get('type') or node.get('kind')
    if kind in ('ADD', 'SUB', 'NEGATE', 'SEL'):
        keys = {'ADD': ('lhsp', 'rhsp'), 'SUB': ('lhsp', 'rhsp'),
                'NEGATE': ('lhsp',), 'SEL': ('fromp', 'lsbp')}[kind]
        operands = [node.get(key, []) for key in keys]
        if any(len(operand) != 1 for operand in operands): return None
        values = [constant_index(operand[0]) for operand in operands]
        if None in values: return None
        if kind == 'ADD': return values[0] + values[1]
        if kind == 'SUB': return values[0] - values[1]
        if kind == 'NEGATE': return -values[0]
        width = node.get('widthConst', node.get('width', 0))
        if not 0 < width <= 64 or not 0 <= values[1] <= 64: return None
        return (values[0] >> values[1]) & ((1 << width) - 1)
    if kind != 'CONST': return None
    value = node.get('name', '')
    match = re.fullmatch(r"\d+'[sS]?([hHbBoOdD])([0-9a-fA-F_]+)", value)
    try:
        if match: return int(match[2], {'h': 16, 'b': 2, 'o': 8, 'd': 10}[match[1].lower()])
        return int(value)
    except ValueError:
        return None


def array_reads(tree, ranges, found, indices=()):
    """Record array reads in declaration order coordinates. None allows any element."""
    if isinstance(tree, list):
        for node in tree: array_reads(node, ranges, found, indices)
    elif isinstance(tree, dict):
        kind = tree.get('type')
        if kind == 'ARRAYSEL':
            subscript = tree.get('bitp', [])
            index = constant_index(subscript[0]) if len(subscript) == 1 else None
            array_reads(tree.get('fromp', []), ranges, found, (index, *indices))
            array_reads(subscript, ranges, found)
        elif kind == 'VARREF':
            addr = tree.get('varp')
            if addr not in ranges or tree.get('access') not in ('RD', 'RW'): return
            positions = []
            for index, (left, right) in zip(indices, ranges[addr]):
                if index is None or not 0 <= index <= abs(right - left):
                    positions.append(None)
                else:
                    positions.append(index if left <= right else left - right - index)
            found.setdefault(addr, set()).add(tuple(positions))
        else:
            for key, child in tree.items():
                if isinstance(child, (dict, list)):
                    # Packed selects don't restrict the selected unpacked dimension.
                    array_reads(child, ranges, found, indices if kind == 'SEL' and key == 'fromp' else ())


def array_writes(tree, key, ranges, found, indices=()):
    """Visit only assignable operands, excluding reads of lvalue indices."""
    for node in tree:
        kind = node.get('type') or node.get('kind')
        if kind == 'ARRAYSEL':
            subscript = node.get('bitp', [])
            index = constant_index(subscript[0]) if len(subscript) == 1 else None
            array_writes(node.get('fromp', []), key, ranges, found, (index, *indices))
        elif kind == 'SEL':
            array_writes(node.get('fromp', []), key, ranges, found, indices)
        elif kind == 'CONCAT':
            for operand in ('lhsp', 'rhsp'):
                array_writes(node.get(operand, []), key, ranges, found, indices)
        elif kind == 'VARREF' and (addr := node.get(key)) in ranges:
            positions = tuple(
                None if index is None or not 0 <= index <= abs(right-left)
                else index if left <= right else left-right-index
                for index, (left, right) in zip(indices, ranges[addr])
            )
            found.setdefault(addr, set()).add(positions)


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
                if access and n.get('access') not in (access, 'RW'): continue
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
        ranges = {addr: bounds for addr in var_addrs if (bounds := array_ranges(nodes[addr], nodes))}
        refs, boundaries = analyser(var_addrs)
        statements = []

        def record(node, kind, reads, writes, controls=(), read_trees=None):
            position = loc(node)
            controls = list(controls)
            accesses = {}
            if not ranges.keys().isdisjoint(reads):
                array_reads(node if read_trees is None else read_trees, ranges, accesses)
            control_accesses = {}
            if ranges and controls:
                array_reads([t for t, _ in controls], ranges, control_accesses)
            tid = new_template({
                'kind': kind, 'location': position, 'text': text_of(position),
                'expression': expression(node), 'boundaries': boundaries(node),
                'controls': [{'expression': expression(t), 'branch': branch} for t, branch in controls],
                'semantics': 'static-candidate'})
            write_accesses = {}
            if not ranges.keys().isdisjoint(writes):
                array_writes(node.get('lhsp', []), 'varp', ranges, write_accesses)
            statements.append((tid, kind, tuple(sorted(reads)), tuple(sorted(writes)),
                               tuple(tuple(sorted(refs(t))) for t, _ in controls), accesses, control_accesses, write_accesses))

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
                bodies = []
                for call in walk(tree.get('rhsp', [])):
                    if call['type'] == 'FUNCREF':
                        body = nodes.get(call.get('taskp'), {})
                        reads |= refs(body, 'RD')
                        bodies.append(body)
                record(tree, k, reads, writes, controls, [tree, *bodies])
            elif k == 'TASKREF':
                target = nodes.get(tree.get('taskp'), {})
                record(tree, 'CALL', refs(tree, 'RD') | refs(target, 'RD'), refs(tree, 'WR') | refs(target, 'WR'), controls, [tree, target])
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
        template = {'statements': statements, 'calls': calls, 'refs': refs, 'boundaries': boundaries, 'ranges': ranges}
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
            accesses = {}
            if template['ranges'] and direction == 'INPUT':
                array_reads(expr, template['ranges'], accesses)
            write_accesses = {}
            if template['ranges'] and direction == 'OUTPUT' and not cell.get('rangep'):
                array_writes(expr, 'varp', template['ranges'], write_accesses)
            # Whole-array ports with matching shapes map by declaration order,
            # even when the parent and child use different index ranges.
            parent_array = template['ranges'].get(expr[0].get('varp'), []) if len(expr) == 1 and expr[0].get('type') == 'VARREF' else []
            port_array = array_ranges(nodes.get(target, {}), nodes) if parent_array else []
            preserves_index = bool(parent_array and direction in ('INPUT', 'OUTPUT') and not cell.get('rangep')
                                   and [abs(a-b) for a, b in parent_array] == [abs(a-b) for a, b in port_array])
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
            pins.append((tid, pin.get('name'), target, direction, tuple(sorted(refs(expr))), tuple(connections), accesses, write_accesses, preserves_index))
        cell_templates[cell['addr']] = pins
        return pins

    def emit(iid, owner, tid, kind, reads, writes, controls, child=None, port=None, extra=None,
             array_accesses=None, control_accesses=None, write_accesses=None, preserves_index=False):
        counters['statement'] += 1
        sid = _hid(f"{iid}|{kind}|{counters['statement']}")
        payload = {'reads': sorted(reads), 'writes': sorted(writes), 'controls': [sorted(c) for c in controls]}
        if extra: payload['port'] = extra
        if array_accesses: payload['arrayReads'] = array_accesses
        if control_accesses: payload['arrayControls'] = control_accesses
        if write_accesses: payload['arrayWrites'] = write_accesses
        if preserves_index: payload['arrayPort'] = True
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
    def rebind_accesses(accesses, mapping):
        return {mapping[addr]: sorted(values, key=encode) for addr, values in accesses.items()}

    for done, ctx in enumerate(contexts.values()):
        if progress and done % 2000 == 0: progress('trace', 70 + int(25 * done / total), f'建立静态 driver/load 图 {done}/{total}')
        iid, mapping = ctx['id'], ctx['vars']
        template = module_template(ctx)
        for tid, kind, reads, writes, controls, accesses, control_accesses, write_accesses in template['statements']:
            r = {mapping[a] for a in reads}
            w = {mapping[a] for a in writes}
            owner = next((symbol_info[s][0] for s in sorted(w | r) if s in symbol_info), iid)
            emit(iid, owner, tid, kind, r, w, [{mapping[a] for a in c} for c in controls],
                 array_accesses=rebind_accesses(accesses, mapping), control_accesses=rebind_accesses(control_accesses, mapping),
                 write_accesses=rebind_accesses(write_accesses, mapping))
        for call in template['calls']:
            p = call['location']
            data = {'id': digest([iid, p, call['name'], 'call'])[:24], 'instance': iid, **call}
            data['expression'] = json.loads(call['expression'])
            call_rows.append((data['id'], iid, p['file'], p['line'], p['column'], p['endColumn'], encode(data)))
        for cell, child_id in ctx['cells']:
            child = contexts[child_id]
            for tid, port, target_addr, direction, parent_addrs, connections, accesses, write_accesses, preserves_index in cell_template(cell, ctx, template):
                target = child['vars'].get(target_addr)
                if not target: continue
                parent_symbols = {mapping[a] for a in parent_addrs}
                if direction == 'INPUT': reads, writes = parent_symbols, {target}
                elif direction == 'OUTPUT': reads, writes = {target}, parent_symbols
                else: reads = writes = parent_symbols | {target}
                extra = {'parent': iid, 'child': child_id,
                         'connections': [{'symbol': mapping[a], 'location': p} for a, p in connections]}
                emit(iid, iid, tid, 'PORT', reads, writes, (), child_id, port, extra,
                     array_accesses=rebind_accesses(accesses, mapping), write_accesses=rebind_accesses(write_accesses, mapping),
                     preserves_index=preserves_index)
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
                'semantics': 'static-candidate',
                **{key: dynamic[key] for key in ('arrayReads', 'arrayControls', 'arrayWrites', 'arrayPort') if key in dynamic}}


def trace_query(conn, symbol, direction='drivers', depth=4, budget=100, controls=True, direct=False, indices=None):
    if direction not in ('drivers', 'loads'): raise ValueError('direction must be drivers or loads')
    depth = max(1, min(int(depth), 32)); budget = max(1, min(int(budget), 1000))
    lookup, other = ('target', 'source') if direction == 'drivers' else ('source', 'target')
    load = StatementLoader(conn)
    ranges_cache = {}
    def array_descriptor(sid):
        if sid not in ranges_cache:
            row = conn.execute('select name,payload from symbols where id=?', (sid,)).fetchone()
            ranges_cache[sid] = (row[0], json.loads(row[1]).get('arrayRanges', [])) if row else ('', [])
        return ranges_cache[sid]

    def writes_for(statement, sid):
        if sid in statement.get('arrayWrites', {}):
            return statement['arrayWrites'][sid]
        # Offline indexes already contain the elaborated lvalue expression.
        name, ranges = array_descriptor(sid)
        if not ranges: return [[]]
        expression = statement.get('expression') or {}
        if statement.get('kind') == 'PORT':
            if expression.get('direction') != 'OUTPUT' or any('instance array' in issue for issue in statement['boundaries']):
                return [[]]
            tree = expression.get('value', [])
        else:
            tree = expression.get('lhsp', [])
        # A saved expression identifies variables by name. Ambiguous names
        # in concatenated writes must remain conservative.
        if sum(array_descriptor(w)[0] == name for w in statement['writes']) != 1:
            return [[]]
        accesses = {}
        array_writes(tree, 'name', {name: ranges}, accesses)
        return accesses.get(name, [[]])

    root_ranges = array_descriptor(symbol)[1] if indices or (direction == 'loads' and direct) else []
    positions = None
    if root_ranges and isinstance(indices, list) and 0 < len(indices) <= len(root_ranges):
        if all(type(i) is int and min(a, b) <= i <= max(a, b) for i, (a, b) in zip(indices, root_ranges)):
            positions = tuple(abs(i - a) for i, (a, _) in zip(indices, root_ranges))
    queue = deque([(symbol, 0, (symbol,), positions)]); visited = set(); edges = []; edge_ids = set()
    statements = {}; found = {symbol}; truncated = False; cycles = []
    if direct and not (direction == 'loads' and root_ranges and controls):
        kinds = " and kind in ('data','port','read')"
    else:
        kinds = "" if controls else " and kind!='control'"
    adjacent = f'from edges where {lookup}=?{kinds}'

    def candidates(current, selected):
        if selected is None:
            return conn.execute(f'select rowid as id,source,target,statement,kind {adjacent} order by statement,rowid', (current,))
        # Reject disjoint, single fixed accesses before loading statement templates.
        # Keep missing metadata (legacy indexes), dynamic/whole accesses and
        # multiple accesses for the full multidimensional check below.
        key = json.dumps(current)
        paths = (f'$.arrayWrites.{key}',) if direction == 'drivers' else (
            f'$.arrayControls.{key}', f'$.arrayReads.{key}')
        access = '?' if direction == 'drivers' else "case when e.kind='control' then ? else ? end"
        return conn.execute(f'''
            with candidates as (
                select e.id,e.source,e.target,e.statement,e.kind,json_extract(s.payload,{access}) accesses
                from (select rowid as id,* {adjacent}) e join statements s on s.id=e.statement
            )
            select id,source,target,statement,kind from candidates
            where json_extract(accesses,'$[0][0]') is null
               or json_extract(accesses,'$[0][0]')=?
               or json_array_length(accesses)>1
            order by statement,id''', (*paths, current, selected[0]))

    while queue:
        current, level, path, selected = queue.popleft()
        if (current, selected) in visited: continue
        visited.add((current, selected))
        for row in candidates(current, selected):
            item = dict(row)
            sid = item['statement']
            statement = statements.get(sid)
            if selected is not None:
                if statement is None: statement = load(sid)
                if direction == 'drivers':
                    accesses = writes_for(statement, current)
                else:
                    accesses = statement.get('arrayControls' if item['kind'] == 'control' else 'arrayReads', {}).get(current, [[]])
                matching = [access for access in accesses if all(a is None or a == b for a, b in zip(access, selected))]
                if not matching: continue
                if any(None in access[:len(selected)] for access in matching): item['arrayAccess'] = 'dynamic'
                elif any(len(access) < len(selected) for access in matching): item['arrayAccess'] = 'whole'
            if len(edges) >= budget: truncated = True; break
            endpoint = item[other]
            item['depth'] = level + 1; item['cycle'] = endpoint in path if endpoint else False
            if item['id'] not in edge_ids:
                edge_ids.add(item['id'])
                edges.append(item)
                if item['cycle']: cycles.append(item['id'])
            if sid not in statements: statements[sid] = statement or load(sid)
            if endpoint:
                found.add(endpoint)
                next_selection = selected if statements[sid].get('arrayPort') else None
                if not item['cycle'] and (endpoint, next_selection) not in visited and (not direct or item['kind'] == 'port'):
                    if level+1 < depth: queue.append((endpoint, level+1, (*path, endpoint), next_selection))
                    elif conn.execute(f'select 1 {adjacent} limit 1', (endpoint,)).fetchone(): truncated = True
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
