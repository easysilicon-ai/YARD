#!/usr/bin/env python3
"""Exercise the packaged macOS WebView with the demo, retaining an IPC report."""
import json
import os
from pathlib import Path
import subprocess
import time

root = Path(__file__).resolve().parents[1]
release = root/'src-tauri/target/release/bundle/macos/Yard.app/Contents/MacOS/yard-desktop'
debug = root/'src-tauri/target/debug/bundle/macos/Yard.app/Contents/MacOS/yard-desktop'
binary = release if release.exists() else debug
report = root/'docs/native-smoke.json'
report.unlink(missing_ok=True)
(root/'.yard').mkdir(exist_ok=True)
with open(root/'.yard/native-smoke.log', 'w') as log:
    proc = subprocess.Popen([str(binary), str(root/'examples/demo/yard.json')],
                            env=dict(os.environ, YARD_SMOKE_REPORT=str(report),
                                     YARD_PYTHON='/deliberately/missing/python'),
                            stdout=log, stderr=log)
    try:
        deadline = time.monotonic()+130
        while time.monotonic() < deadline:
            try: data=json.loads(report.read_text())
            except (FileNotFoundError, json.JSONDecodeError): data={}
            if data.get('stage') == 'passed':
                assert data['native'] and data['loaded']
                assert data['origin'] == 'tauri://localhost'
                assert data['binding'] == 'matched'
                assert data['waveform']['provenance'] == 'verified'
                assert data['adapter']['frozen'], data['adapter']
                assert data['sourceClick'] and data['sourceDoubleClick']
                assert data['driverEnabled'] and data['loadsEnabled']
                assert data['tracePosition'].startswith('Driver ')
                assert data['cursor'] == '9007199254740993'
                assert data['sourceWaveValue'] == '1'
                assert not data['health']['errors']
                print('YARD_NATIVE_PASS: packaged WebView, source click/double-click trace, Driver/Loads controls, bundled adapter, FST, signal add, exact cursor, source waveform value')
                break
            if data.get('stage') == 'failed' or proc.poll() is not None:
                raise RuntimeError(f'Native smoke failed; see {report} and .yard/native-smoke.log')
            time.sleep(1)
        else: raise TimeoutError('Native smoke did not finish within 130 seconds')
    finally:
        proc.terminate()
        try: proc.wait(timeout=5)
        except subprocess.TimeoutExpired: proc.kill();proc.wait()
