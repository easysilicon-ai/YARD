"""Trace behavior against real elaboration, including independent instance identities."""
from contextlib import closing
import json
from pathlib import Path
import shutil
import sqlite3
import sys
import tempfile
import unittest
sys.path.insert(0, str(Path(__file__).resolve().parents[1]/'scripts'))
import yard
ROOT = Path(__file__).resolve().parents[1]

class SourceLocationTests(unittest.TestCase):
    def test_approximate_ast_column_is_anchored_to_identifier(self):
        lines = {'source': ["    logic clk = 1'b0;", "    lane < `LANE_WIDTH; lane++"]}
        wrong = {'file': 'source', 'line': 1, 'column': 17,
                 'endLine': 1, 'endColumn': 21}
        fixed = yard.normalize_token_location(wrong, 'clk', lines)
        self.assertEqual(fixed, {'file': 'source', 'line': 1, 'column': 11,
                                 'endLine': 1, 'endColumn': 14})
        macro = {'file': 'source', 'line': 2, 'column': 14,
                 'endLine': 2, 'endColumn': 18}
        fixed = yard.normalize_token_location(macro, 'lane', lines)
        self.assertEqual(lines['source'][1][fixed['column'] - 1:fixed['endColumn'] - 1], 'lane')

    def test_identifier_boundaries_and_utf16_columns(self):
        lines = {'source': ['// 🚀 clk_extra clk']}
        hint = {'file': 'source', 'line': 1, 'column': 4,
                'endLine': 1, 'endColumn': 7}
        fixed = yard.normalize_token_location(hint, 'clk', lines)
        self.assertEqual(fixed['column'], 17)
        self.assertEqual(fixed['endColumn'], 20)
        self.assertIsNone(yard.normalize_token_location(hint, 'missing', lines))

class TraceTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='yard-trace-')
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        shutil.copy(ROOT/'examples/trace/design.sv', self.root/'design.sv')
        cfg = json.loads((ROOT/'examples/trace/yard.json').read_text())
        cfg['verilator'] = str(ROOT.parent/'verilator/bin/verilator')
        (self.root/'yard.json').write_text(json.dumps(cfg))
        self.cfg = yard.manifest(self.root/'yard.json');yard.build(self.cfg)
    def symbol(self, *parts):
        with yard.database(self.cfg) as db:
            return next(s for s in yard.rows(db,'symbols') if s['path']==['trace_top',*parts])
    def trace(self, s, **args):
        return yard.api(dict(manifest=self.cfg['manifest'], action='trace', id=s['id'], **args))
    def test_cross_port_driver_and_load_closure(self):
        result = self.symbol('result');data = self.symbol('data')
        drivers = self.trace(result, depth=12, controls=False)
        paths = [s['path'] for s in drivers['symbols'].values()]
        for path in [('b','dout'),('b','din'),('intermediate',),('a','dout'),('a','din'),('data',)]:
            self.assertIn(['trace_top',*path],paths)
        self.assertNotIn(['trace_top','enable'],paths)
        loads = self.trace(data,direction='loads',depth=12,controls=False)
        self.assertIn(result['id'], loads['symbols'])
        self.assertTrue(any(s['expression'].get('direction')=='INPUT' and 'CONCAT' in json.dumps(s['expression']) for s in drivers['statements'].values()))
        self.assertTrue(any('signal granularity' in ' '.join(s['boundaries']) for s in drivers['statements'].values()))

        direct = self.trace(result, depth=32, direct=True)
        writes = [direct['statements'][edge['statement']] for edge in direct['edges'] if edge['kind'] == 'data']
        self.assertEqual({s['location']['line'] for s in writes}, {10, 11})
        self.assertEqual({s['instance'] for s in writes}, {self.symbol('b', 'dout')['instance']})
        self.assertNotIn(data['id'], direct['symbols'])
        direct_loads = self.trace(data, direction='loads', depth=32, direct=True)
        self.assertTrue(any(e['kind'] == 'data' for e in direct_loads['edges']))
        self.assertNotIn(result['id'], direct_loads['symbols'])

    def test_parent_connection_returns_actual_signal_token(self):
        port = self.symbol('b', 'dout')
        connection = yard.api(dict(
            manifest=self.cfg['manifest'], action='parent_connection', id=port['id']))
        self.assertEqual(connection['instance'], self.symbol('result')['instance'])
        self.assertEqual(connection['port'], 'dout')
        self.assertEqual(connection['symbol']['path'], ['trace_top', 'result'])
        with yard.database(self.cfg) as db:
            source = db.execute('select content from sources where id=?',
                                (connection['location']['file'],)).fetchone()[0]
        span = connection['location']
        line = source.splitlines()[span['line'] - 1]
        self.assertEqual(line[span['column'] - 1:span['endColumn'] - 1], 'result')
        self.assertIsNone(yard.api(dict(
            manifest=self.cfg['manifest'], action='parent_connection',
            id=self.symbol('result')['id'])))

    def test_all_indexed_symbol_locations_cover_their_source_token(self):
        with yard.database(self.cfg) as db:
            sources = {row['id']: row['content'].splitlines()
                       for row in db.execute('select id,content from sources')}
            for symbol in yard.rows(db, 'symbols'):
                locations = [symbol.get('location')]
                locations += [dict(file=row['file'], line=row['line'], column=row['col'],
                                   endLine=row['endline'], endColumn=row['endcol'])
                              for row in db.execute('select * from refs where symbol=?',
                                                    (symbol['id'],))]
                for location in filter(None, locations):
                    line = sources[location['file']][location['line'] - 1]
                    token = line[location['column'] - 1:location['endColumn'] - 1]
                    self.assertIn(token, (symbol['name'], '\\' + symbol['name']))
    def test_control_branches_clock_and_constant_drivers(self):
        t = self.trace(self.symbol('a','dout'),depth=1)
        controls = {t['symbols'][e['source']]['name'] for e in t['edges'] if e['kind']=='control'}
        self.assertEqual(controls, {'clk','en'})
        branches = {c['branch'] for s in t['statements'].values() for c in s['controls']}
        self.assertTrue({'true','false','event'}<=branches)
        self.assertTrue(any(e['source'] is None for e in t['edges']))
        self.assertTrue(t['truncated'])
    def test_call_definition_keeps_instance_context(self):
        for instance in ['a','b']:
            symbol = self.symbol(instance,'dout')
            calls = yard.api(dict(manifest=self.cfg['manifest'],action='calls',instance=symbol['instance']))
            self.assertEqual({c['name'] for c in calls},{'increment','announce'})
            self.assertTrue(all(c['state']=='resolved-static' for c in calls))
            self.assertEqual({c['target']['line'] for c in calls},{3,6})
            for c in calls:self.assertEqual(c['instance'],symbol['instance'])
    def test_cycle_and_budget_stop_without_hiding_multi_drivers(self):
        path=self.root/'design.sv';path.write_text(path.read_text().replace("else dout <= '0;",'else dout <= dout + 1;'))
        yard.build(self.cfg)
        t=self.trace(self.symbol('a','dout'),depth=12)
        self.assertTrue(t['cycles']);self.assertLess(len(t['edges']),100)
        limited=self.trace(self.symbol('result'),depth=12,budget=2)
        self.assertLessEqual(len(limited['edges']),2);self.assertTrue(limited['truncated'])
        assigns={e['statement'] for e in t['edges'] if e['target']==t['root'] and e['kind']=='data'}
        self.assertEqual(len(assigns),2)
    def test_hierarchical_reference_does_not_guess_same_definition_instance(self):
        path=self.root/'design.sv';path.write_text(path.read_text().replace('  function automatic', '  wire [7:0] observed = trace_top.a.dout;\n  function automatic'))
        yard.build(self.cfg)
        t=self.trace(self.symbol('b','observed'),depth=1)
        self.assertNotIn(self.symbol('b','dout')['id'],t['symbols'])
        self.assertTrue(any('scope resolution' in ' '.join(s['boundaries']) for s in t['statements'].values()))

    def test_dynamic_write_index_preserves_address_dependency(self):
        path=self.root/'design.sv';path.write_text(path.read_text().replace("else dout <= '0;",'else dout[din[2:0]] <= en;'))
        yard.build(self.cfg)
        t=self.trace(self.symbol('a','dout'),depth=1)
        self.assertTrue(any('dynamic index' in ' '.join(s['boundaries']) for s in t['statements'].values()))
        self.assertIn(self.symbol('a','din')['id'],t['symbols'])

    def test_array_element_drivers_follow_only_the_connected_generate_branch(self):
        (self.root/'design.sv').write_text("""
module writer(input logic [7:0] din, output logic [7:0] dout);
  assign dout = din;
endmodule
module trace_top(input logic [7:0] data, input logic [3:0] index,
                 output wire [7:0] result [65:2], output logic [7:0] local_data [2:5]);
  for (genvar lane = 2; lane <= 65; lane++) begin : lanes
    writer u_writer(.din(data), .dout(result[lane]));
  end
  always_comb begin
    local_data[2] = data;
    local_data[5] = data ^ 8'hff;
    local_data[index] = '0;
  end
endmodule
""")
        yard.build(self.cfg)
        expected = {self.symbol('lanes[5]', 'u_writer', 'dout')['instance']}
        def drivers(result):
            return [result['statements'][edge['statement']] for edge in result['edges']
                    if edge['kind'] == 'data']
        for direct in (True, False):
            result = self.trace(self.symbol('result'), direct=direct, indices=[5], controls=False)
            self.assertEqual({item['instance'] for item in drivers(result)
                              if item['text'] == 'assign dout = din;'}, expected)
        local = self.trace(self.symbol('local_data'), direct=True, indices=[5])
        self.assertEqual({item['text'] for item in drivers(local)}, {
            "local_data[5] = data ^ 8'hff;", "local_data[index] = '0;",
        })
        with closing(sqlite3.connect(Path(self.cfg['cache'])/'design.sqlite')) as db:
            db.row_factory = sqlite3.Row
            queries = []
            result_id = self.symbol('result')['id']
            db.set_trace_callback(queries.append)
            selected = yard.trace_query(db, result_id, direct=True, indices=[5])
            db.set_trace_callback(None)
            self.assertEqual({item['instance'] for item in drivers(selected)}, expected)
            self.assertLess(len(queries), 20, 'unrelated lanes must not load statement templates')
            # A previously exported offline index has expressions but no arrayWrites.
            db.execute("update statements set payload=json_remove(payload,'$.arrayWrites')")
            legacy = yard.trace_query(db, self.symbol('result')['id'], direct=True, indices=[5])
            self.assertEqual({item['instance'] for item in drivers(legacy)}, expected)

class RealSPITraceTests(unittest.TestCase):
    @unittest.skipUnless((ROOT.parent/'pulpino__spi_master__ip_verification').exists(), 'local SPI project not installed')
    def test_serial_output_reaches_apb_data_and_loads_return_to_output(self):
        cfg=yard.manifest(ROOT/'examples/spi/yard.json');yard.build(cfg)
        with yard.database(cfg) as db:
            symbols=yard.rows(db,'symbols')
            output=next(s for s in symbols if s['path']==['apb_spi_master','spi_sdo0'])
            data=next(s for s in symbols if s['path']==['apb_spi_master','PWDATA'])
            drivers=yard.trace_query(db,output['id'],depth=20,budget=500,controls=False)
            self.assertIn(data['id'],drivers['symbols'])
            self.assertIn(['apb_spi_master','u_spictrl','u_txreg','data_int'],[s['path'] for s in drivers['symbols'].values()])
            loads=yard.trace_query(db,data['id'],direction='loads',depth=20,budget=1000,controls=False)
            self.assertIn(output['id'],loads['symbols'])

class ArrayLoadTests(unittest.TestCase):
    def test_fixed_indices_keep_whole_and_dynamic_reads_across_ports(self):
        with tempfile.TemporaryDirectory(prefix='yard-array-trace-') as folder:
            root = Path(folder)
            shutil.copy(ROOT/'examples/array_trace/design.sv', root/'design.sv')
            config = json.loads((ROOT/'examples/array_trace/yard.json').read_text())
            config['verilator'] = str(ROOT.parent/'verilator/bin/verilator')
            manifest = root/'yard.json'
            manifest.write_text(json.dumps(config))
            cfg = yard.manifest(manifest)
            info = yard.build(cfg)
            with yard.database(cfg) as conn:
                symbols = {row['name']: row for row in yard.rows(conn, 'symbols', 'where instance=?', (info['root'],))}

            def loads(name, indices=None):
                result = yard.api(dict(manifest=str(manifest), action='trace', id=symbols[name]['id'],
                                       direction='loads', depth=32, direct=True, indices=indices))
                return {result['statements'][edge['statement']]['text']: edge.get('arrayAccess')
                        for edge in result['edges'] if edge['kind'] != 'port'}

            all_loads = loads('data')
            self.assertIn('assign other = values[9];', all_loads)
            fixed = loads('data', [7])
            self.assertEqual(fixed, {
                'assign first = data[7];': None,
                'assign selected = values[11];': None,
                'assign dynamic_value = values[9 + index];': 'dynamic',
                'assign whole = data;': 'whole',
                "if (data[7] != 0) saved = 8'hff;": None,
            })
            self.assertEqual(loads('matrix', [2, -1]), {'assign nested = matrix[2][-1];': None})
            self.assertEqual(loads('matrix', [2, 1]), {'assign nested_other = matrix[2][1];': None})

if __name__=='__main__':unittest.main()
