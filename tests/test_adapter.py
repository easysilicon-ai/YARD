import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
sys.path.insert(0, str(Path(__file__).resolve().parents[1]/"scripts"))
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('yard', ROOT/'scripts/yard.py')
yard = importlib.util.module_from_spec(spec); spec.loader.exec_module(yard)

class AdapterTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='yard-test-')
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        for name in ['counter.sv','tb.sv','files.f','yard.json']:
            shutil.copy(ROOT/'examples/demo'/name, self.root/name)
        config=json.loads((self.root/'yard.json').read_text())
        config['verilator']=str(ROOT.parent/'verilator/bin/verilator')
        (self.root/'yard.json').write_text(json.dumps(config))
        self.config=yard.manifest(self.root/'yard.json')
        self.info=yard.build(self.config)
    def api(self,action,**args): return yard.api(dict(manifest=str(self.root/'yard.json'), action=action, **args))
    def instance(self,path):
        with yard.database(self.config) as conn:
            return yard.rows(conn,'instances','where path=?',(yard.encode(path),))[0]
    def symbol(self,path,name):
        return next(s for s in self.api('symbols',instance=self.instance(path)['id']) if s['name']==name)
    def test_instance_and_generate_identity(self):
        a=self.symbol(['tb','u0'],'count'); b=self.symbol(['tb','u1'],'count')
        self.assertNotEqual(a['id'],b['id']); self.assertEqual(a['location'],b['location'])
        self.assertEqual((a['width'],b['width']),(8,12))
        g=self.instance(['tb','lanes[1]','unit_counter'])
        self.assertEqual(g['parent'],self.instance(['tb','lanes[1]'])['id'])
        self.assertEqual(g['parameters']['STEP'],"32'h2")
        self.assertEqual(self.api('file_instances',file=a['location']['file']).__len__(),4)
        top = self.instance(['tb'])
        query = dict(instance=top['id'], file=top['location']['file'])
        scopes = self.api('source_context', **query)['scopes']
        lanes = [['tb', 'lanes[0]'], ['tb', 'lanes[1]']]
        self.assertEqual(sorted(row['path'] for row in scopes), lanes)
        locals_ = [span for span in self.api('trackable', locals=True, **query)
                   if span['name'] == 'value' and span['access'] == 'DECL']
        self.assertEqual(len(locals_), 1)
        self.assertEqual(sorted(locals_[0]['branches'].values()), lanes)

    def test_selector_macros_use_only_unambiguous_literal_expansions(self):
        lines = ['a = data[`IDX];'] * 4
        preprocessed = """`line 1 "use.sv" 1
a = data[3];
a = data[2'h2];
a = data[(2+1)];
a = data[1];
`line 4 "use.sv" 1
a = data[0];
"""
        actual = yard.numeric_macros(preprocessed, {'use.sv': 'f'}, {'f': lines})
        self.assertEqual(actual, {'f': {1: {'IDX': '3'}, 2: {'IDX': "2'h2"}, 4: {}}})
    def test_exact_source_resolution_and_references(self):
        symbol=self.symbol(['tb','u1'],'count'); loc=symbol['location']
        self.assertEqual(self.api('resolve',instance=symbol['instance'],file=loc['file'],line=loc['line'],column=loc['column'])[0]['id'],symbol['id'])
        refs=self.api('references',id=symbol['id'])
        self.assertTrue(any(r['access']=='WR' for r in refs));self.assertTrue(any(r['access']=='RD' for r in refs))
        source=self.api('source',id=loc['file'])
        self.assertEqual(source['content'].splitlines()[loc['line']-1][loc['column']-1:loc['endColumn']-1],'count')
    def test_cache_reuse_snapshot_and_invalidation(self):
        cached=yard.build(self.config);self.assertTrue(cached['cacheHit'])
        source=self.symbol(['tb','u0'],'count')['location']['file']
        old=self.api('source',id=source)['content']
        (self.root/'counter.sv').write_text('// changed\n'+old)
        self.assertTrue(self.api('source',id=source)['changed'])
        metadata = self.api('source', id=source, metadataOnly=True)
        self.assertTrue(metadata['changed'])
        self.assertNotIn('content', metadata)
        self.assertEqual(self.api('source',id=source)['content'],old)
        rebuilt=yard.build(self.config);self.assertFalse(rebuilt['cacheHit']);self.assertNotEqual(rebuilt['buildId'],self.info['buildId'])
    def test_nested_filelist_and_include_are_dependencies(self):
        (self.root/'inc.svh').write_text('`define COUNTER_WIDTH 8\n')
        source=(self.root/'counter.sv').read_text().replace('WIDTH = 8','WIDTH = `COUNTER_WIDTH')
        (self.root/'counter.sv').write_text('`include "inc.svh"\n'+source)
        (self.root/'files.f').write_text('-f nested.f\n')
        (self.root/'nested.f').write_text('+incdir+.\ncounter.sv\ntb.sv\n')
        yard.build(self.config)
        self.assertTrue(yard.build(self.config)['cacheHit'])
        (self.root/'inc.svh').write_text('`define COUNTER_WIDTH 9\n')
        self.assertFalse(yard.build(self.config)['cacheHit'])
        self.assertEqual(self.symbol(['tb','lanes[0]','unit_counter'],'count')['width'],9)
        (self.root/'nested.f').write_text('+incdir+.\n+define+OTHER_FLAG\ncounter.sv\ntb.sv\n')
        self.assertFalse(yard.build(self.config)['cacheHit'])
    def test_mapping_uses_full_paths_and_checks_width(self):
        a=self.symbol(['tb','u0'],'count'); b=self.symbol(['tb','u1'],'count')
        result=yard.bind(self.config,[{'path':['TOP','tb','u0','count'],'width':8},{'path':['tb','u1','count'],'width':8}])['bindings']
        self.assertEqual(result[a['id']]['state'],'matched')
        self.assertEqual(result[b['id']]['state'],'width_mismatch')
        self.assertEqual(result[self.symbol(['tb','lanes[0]','unit_counter'],'count')['id']]['state'],'unmapped')
    def test_escaped_identifier_and_ambiguous_wave(self):
        signal=self.symbol(['tb'],'status.ready');self.assertEqual(signal['path'],['tb','status.ready'])
        item={'path':['tb','status','ready'],'width':8}
        result=yard.bind(self.config,[item])['bindings'][signal['id']]
        self.assertEqual(result['state'],'matched');self.assertEqual(result['method'],'verilator-pretty-name')
        self.assertEqual(yard.bind(self.config,[item,item])['bindings'][signal['id']]['state'],'ambiguous')
    def test_failed_rebuild_preserves_index(self):
        (self.root/'tb.sv').write_text('this is invalid HDL')
        with self.assertRaises(RuntimeError):yard.build(self.config)
        self.assertEqual(self.api('info')['buildId'],self.info['buildId'])
        self.assertTrue(self.api('info')['sourceChanges'])
    def test_wave_provenance_and_exact_session_time(self):
        wave=self.root/'test.fst';wave.write_bytes(b'identity fixture, not parsed as waveform')
        self.assertEqual(yard.wave_info(self.config,wave)['provenance'],'unverified')
        wave.with_suffix('.fst.yard.json').write_text(json.dumps({'buildId':self.info['buildId'],'waveHash':yard.filehash(wave),'runId':'run-1'}))
        self.assertEqual(yard.wave_info(self.config,wave)['provenance'],'verified')
        wave.write_bytes(b'changed');self.assertEqual(yard.wave_info(self.config,wave)['provenance'],'mismatch')
        state={'buildId':self.info['buildId'],'cursor':'9007199254740993','instance':self.info['root']}
        self.api('session_save',session=state);self.assertEqual(self.api('session_load'),state)

    def test_simulation_stamps_only_new_or_changed_dumps(self):
        run = Path(self.config['cache']) / 'run'
        run.mkdir(exist_ok=True)
        old, new, rewritten = (run / name for name in ('old.fst', 'new.fst', 'rewritten.fst'))
        old.write_bytes(b'unrelated')
        rewritten.write_bytes(b'old')
        def simulate(args, cwd, log, **kwargs):
            if log.name == 'simulation.log':
                new.write_bytes(b'new')
                rewritten.write_bytes(b'replaced')
        with patch.object(yard, 'execute', side_effect=simulate):
            yard.build(self.config, simulate=True)
        self.assertFalse(old.with_suffix('.fst.yard.json').exists())
        self.assertEqual(self.api('wave', path=str(old))['provenance'], 'unverified')
        info = self.api('wave', path=str(new))
        self.assertEqual(info['provenance'], 'verified')
        self.assertEqual(self.api('wave', path=str(rewritten))['runId'], info['runId'])
        # Replacing a dump can preserve both the length and modification time.
        replacement = run / 'replacement'
        replacement.write_bytes(b'bad')
        shutil.copystat(new, replacement)
        os.replace(replacement, new)
        self.assertEqual(self.api('wave', path=str(new))['provenance'], 'mismatch')

    def test_instance_array_and_packed_width(self):
        path=self.root/'tb.sv'
        text=path.read_text().replace('    always #5', '    counter #(.WIDTH(4)) bank[1:0](.clk, .rst_n, .count());\n    logic [1:0][7:0] packed_value;\n    logic [7:0] memory[4];\n    always #5')
        path.write_text(text);yard.build(self.config)
        a=self.symbol(['tb','bank[0]'],'count');b=self.symbol(['tb','bank[1]'],'count')
        self.assertNotEqual(a['id'],b['id']);self.assertEqual(a['width'],4)
        self.assertEqual(self.symbol(['tb'],'packed_value')['width'],16)
        memory = self.symbol(['tb'], 'memory')
        self.assertIsNone(memory['width'])
        elements = [
            {'path': ['tb', 'memory[3]'], 'width': 8},
            {'path': ['TOP', 'tb', 'memory', '[1]'], 'width': 8},
            {'path': ['tb', 'memory_backup', '[0]'], 'width': 8},
        ]
        packed = self.symbol(['tb'], 'packed_value')
        self.assertEqual(packed['packedRanges'], [[1, 0], [7, 0]])
        self.assertEqual(memory['packedRanges'], [[7, 0]])
        packed_elements = [
            {'path': ['tb', 'packed_value', f'[{i}]'], 'width': 8} for i in (1, 0)
        ]
        self.api('bind', signals=elements + packed_elements, store=True)
        self.assertEqual(self.api('symbol', id=memory['id'])['binding'], {
            'state': 'matched', 'method': 'array-elements', 'waves': elements[1::-1],
        })
        self.assertEqual(self.api('wave_lookup', path=elements[1]['path']), [memory['id']])
        self.assertEqual(self.api('symbol', id=packed['id'])['binding']['waves'], packed_elements[::-1])
        duplicate = {'path': ['tb', 'memory[1]'], 'width': 8}
        result = yard.bind(self.config, elements + [duplicate] + packed_elements[:1])['bindings']
        self.assertEqual(result[memory['id']]['state'], 'ambiguous')
        self.assertEqual(result[packed['id']]['state'], 'width_mismatch')

    def test_environment_change_invalidates_filelist_cache(self):
        (self.root/'files.f').write_text('+define+CACHE_TEST=${YARD_TEST_DEFINE}\ncounter.sv\ntb.sv\n')
        old=os.environ.get('YARD_TEST_DEFINE')
        try:
            os.environ['YARD_TEST_DEFINE']='1';one=yard.build(self.config)
            self.assertTrue(yard.build(self.config)['cacheHit'])
            os.environ['YARD_TEST_DEFINE']='2';two=yard.build(self.config)
            self.assertFalse(two['cacheHit']);self.assertNotEqual(one['buildId'],two['buildId'])
        finally:
            if old is None:os.environ.pop('YARD_TEST_DEFINE',None)
            else:os.environ['YARD_TEST_DEFINE']=old

    def test_diagnostics_and_paged_queries(self):
        result=self.api('diagnostics')
        self.assertTrue(result['ok'])
        self.assertTrue(any(c['key']=='verilator' and c['ok'] for c in result['checks']))
        root=self.info['root']
        page=self.api('children_page',parent=root,limit=1,offset=0)
        self.assertEqual(len(page['items']),1)
        instance=page['items'][0]
        symbols=self.api('symbols_page',instance=instance['id'],limit=2,offset=0)
        self.assertLessEqual(len(symbols['items']),2)
        self.assertEqual(symbols['total'],len(self.api('symbols',instance=instance['id'])))
        count=self.symbol(['tb','u0'],'count')
        trackable=self.api('trackable',instance=count['instance'],file=count['location']['file'])
        self.assertTrue(any(span['symbol']==count['id'] and span['name']=='count' for span in trackable))
        top=self.api('instance',id=root)
        top_trackable=self.api('trackable',instance=root,file=top['location']['file'])
        self.assertTrue(any(span.get('kind')=='instance' and span['name']=='u0' for span in top_trackable))

    def test_named_port_connection_anchors_on_operand_not_port_name(self):
        # Verilator locates a pin at its start, so `.clk(clk)` is ambiguous
        # between the child's port name and the connected signal.
        def anchor(line, column, token='clk'):
            position={'file':'f','line':1,'column':column,'endLine':1,'endColumn':column+4}
            found=yard.normalize_token_location(position,token,{'f':[line]})
            return found and line[found['column']-1:found['endColumn']-1], found and found['column']
        text='  .en(~b), .clk(clk));'
        self.assertEqual(anchor(text,12),('clk',17))
        text='    .clk                        (clk),'
        self.assertEqual(anchor(text,5),('clk',34))
        self.assertEqual(anchor('  .clk (  clk  ) ,',3),('clk',11))
        self.assertEqual(anchor('  .clk,',3),('clk',4))  # implicit connection keeps its only token
        self.assertEqual(anchor('  x u(.q(a), .clk(clk_n));',13),(None,None))
        # Real design: no stored reference may sit on a `.name(` port-name token.
        import re
        with yard.database(self.config) as conn:
            sources={r['id']:r['content'].splitlines() for r in conn.execute('select id,content from sources')}
            for ref in conn.execute('select * from refs'):
                line=sources[ref['file']][ref['line']-1]
                self.assertFalse(re.search(r'\.\s*$',line[:ref['col']-1]) and re.match(r'\s*\(',line[ref['endcol']-1:]),line)

    def test_signal_search_ancestors_and_symbol_filters(self):
        hits=self.api('signal_search',query='count')['items']
        paths=[h['path'] for h in hits]
        self.assertIn(['tb','u0','count'],paths);self.assertIn(['tb','lanes[1]','unit_counter','count'],paths)
        self.assertTrue(all(h['name'].lower()=='count' for h in hits[:3]))
        self.assertTrue(all(h['definition'] for h in hits))
        scoped=self.api('signal_search',query='tb.u1.cou*')['items']
        self.assertEqual([h['path'] for h in scoped],[['tb','u1','count']])
        self.assertEqual(self.api('signal_search',query='tb.u.cou*')['items'],[])
        self.assertEqual(self.api('signal_search',query='tb.u?.cou*')['total'],2)
        self.assertEqual(self.api('signal_search',query='')['items'],[])
        self.assertTrue(any(i['path']==['tb','u0'] for i in self.api('search',query='tb.u0')))
        unit=self.instance(['tb','lanes[1]','unit_counter'])
        chain=self.api('ancestors',id=unit['id'])
        self.assertEqual([c['path'][-1] for c in chain],['tb','lanes[1]','unit_counter'])
        u0=self.instance(['tb','u0'])
        filtered=self.api('symbols_page',instance=u0['id'],filter='cou*',limit=50,offset=0)
        self.assertEqual([s['name'] for s in filtered['items']],['count'])
        ports=self.api('symbols_page',instance=u0['id'],direction='ports',limit=50,offset=0)['items']
        self.assertTrue(ports and all(s['direction'] in ('INPUT','OUTPUT','INOUT','REF') for s in ports))

    def test_stored_bindings_are_attached_and_reverse_mapped(self):
        a=self.symbol(['tb','u0'],'count');b=self.symbol(['tb','u1'],'count')
        waves=[{'path':['TOP','tb','u0','count'],'width':8},{'path':['tb','u1','count'],'width':8}]
        summary=self.api('bind',signals=waves,store=True,waveHash='h')
        self.assertEqual(summary['summary']['matched'],1);self.assertEqual(summary['summary']['width_mismatch'],1)
        self.assertEqual(self.api('symbol',id=a['id'])['binding']['state'],'matched')
        self.assertEqual(self.api('symbol',id=b['id'])['binding']['state'],'width_mismatch')
        page=self.api('symbols_page',instance=a['instance'],limit=50,offset=0)['items']
        self.assertTrue(all('binding' in s for s in page))
        self.assertEqual(self.api('wave_lookup',path=['TOP','tb','u0','count']),[a['id']])
        self.assertEqual(self.api('wave_lookup',path=['nope']),[])
        # A rebuilt index must not reuse bindings computed for the previous build.
        (self.root/'counter.sv').write_text('// rebuilt\n'+(self.root/'counter.sv').read_text())
        yard.build(self.config)
        self.assertNotIn('binding',self.api('symbol',id=a['id']) or {})
        self.assertEqual(self.api('wave_lookup',path=['TOP','tb','u0','count']),[])

    def test_independent_wave_bindings_for_concurrent_views(self):
        count = self.symbol(['tb','u0'], 'count')
        path = ['TOP','tb','u0','count']
        for wave, width in [('first', 8), ('second', 12)]:
            self.api('bind', store=True, bindingHash=None, waveHash=wave,
                     signals=[{'path': path, 'width': width}])
        for wave, expected in [('first', 'matched'), ('second', 'width_mismatch')]:
            symbol = self.api('symbol', id=count['id'], bindingHash=wave)
            self.assertEqual(symbol['binding']['state'], expected)
            self.assertEqual(self.api('wave_lookup', path=path, bindingHash=wave),
                             [count['id']] if expected == 'matched' else [])
        self.api('bind', store=True, waveHash='legacy', signals=[{'path': path, 'width': 8}])
        for wave in (None, 'missing'):
            self.assertNotIn('binding', self.api('symbol', id=count['id'], bindingHash=wave))
            self.assertEqual(self.api('wave_lookup', path=path, bindingHash=wave), [])

    def test_persistent_json_service_handles_multiple_requests(self):
        process=subprocess.Popen(
            [sys.executable,str(ROOT/'scripts/yard.py'),'serve'],
            stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True)
        try:
            for action in ('info','children'):
                request={'manifest':str(self.root/'yard.json'),'action':action}
                process.stdin.write(json.dumps(request)+'\n');process.stdin.flush()
                response=json.loads(process.stdout.readline())
                self.assertNotIn('error',response)
                self.assertIn('result',response)
            self.assertIsNone(process.poll())
        finally:
            process.stdin.close()
            try: process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.terminate();process.wait(timeout=5)
            process.stdout.close()

    def test_offline_standalone_sqlite_opens_without_verilator_or_manifest(self):
        # Copy only design.sqlite to an isolated directory with no yard.json or RTL sources.
        isolated = Path(tempfile.mkdtemp(prefix='yard-offline-'))
        self.addCleanup(lambda: shutil.rmtree(isolated, ignore_errors=True))
        copied_db = isolated / 'portable.sqlite'
        shutil.copy(Path(self.config['cache']) / 'design.sqlite', copied_db)
        wave = isolated / 'wave.fst'
        wave.write_bytes(b'dummy wave fixture')

        opened = yard.api({'manifest': str(copied_db), 'action': 'build'})
        self.assertTrue(opened['offline'])
        self.assertFalse(opened['canRebuild'])
        self.assertTrue(opened['cacheHit'])
        self.assertEqual(opened['manifest'], str(copied_db.resolve()))
        self.assertEqual(opened['waveform'], str(wave.resolve()))

        diag = yard.api({'manifest': str(copied_db), 'action': 'diagnostics'})
        self.assertTrue(diag['ok'])
        self.assertTrue(any(c['key'] == 'verilator' and c['ok'] for c in diag['checks']))

        hits = yard.api({'manifest': str(copied_db), 'action': 'signal_search', 'query': 'tb.u0.count'})['items']
        self.assertEqual(len(hits), 1)
        count_sym = hits[0]
        src = yard.api({'manifest': str(copied_db), 'action': 'source', 'id': count_sym['location']['file']})
        self.assertIn('module counter', src['content'])

        traced = yard.api({'manifest': str(copied_db), 'action': 'trace', 'id': count_sym['id'], 'direction': 'drivers'})
        self.assertTrue(traced['edges'])

        bound = yard.api({
            'manifest': str(copied_db),
            'action': 'bind',
            'signals': [{'path': ['TOP', 'tb', 'u0', 'count'], 'width': 8}],
            'store': True,
            'waveHash': 'offline-h',
        })
        self.assertEqual(bound['summary']['matched'], 1)
        self.assertEqual(yard.api({'manifest': str(copied_db), 'action': 'wave_lookup', 'path': ['TOP', 'tb', 'u0', 'count']}), [count_sym['id']])

        with self.assertRaises(ValueError):
            yard.api({'manifest': str(copied_db), 'action': 'build', 'force': True})

    def test_manifest_falls_back_to_existing_index_when_verilator_missing(self):
        cfg = dict(self.config, verilator=str(self.root / 'no-such-verilator'))
        info = yard.build(cfg)
        self.assertTrue(info['offline'])
        self.assertFalse(info['canRebuild'])
        self.assertTrue(info['cacheHit'])
        diag = yard.diagnostics(cfg)
        self.assertTrue(diag['ok'])
        self.assertTrue(any(c['key'] == 'verilator' and c['severity'] == 'warning' for c in diag['checks']))
        with self.assertRaises(RuntimeError):
            yard.build(cfg, force=True)

if __name__=='__main__':unittest.main()
