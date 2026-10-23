# M4 hierarchy stress specification

`yard_stress_top` creates 4096 named generate scopes and one `yard_stress_leaf`
inside each scope. Every leaf has two ports and eight sequential state signals;
the chain connections make cross-instance driver/load traversal measurable.

The fixture is elaboration and index-only. Its purpose is to verify these limits:

- at least 8000 hierarchy nodes and 40000 instance-scoped symbols;
- first index completes within 60 seconds on the recorded development machine;
- cached open completes within 2 seconds;
- root children, instance lookup, symbol page, search, and source lookup P95 stay
  below 150 ms after the index is ready;
- the UI creates at most 250 signal rows per page and hierarchy children remain
  lazy, so initial DOM size does not scale with the entire design;
- cancelling a forced rebuild terminates its process group and preserves the last
  complete SQLite database.

The RTL uses one sequential block per state signal, has explicit widths and a
timescale, and is checked with slang before the Verilator benchmark.
