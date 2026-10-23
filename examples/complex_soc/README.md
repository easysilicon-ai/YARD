# Complex mini SoC fixture

This self-checking design is intended for manual Yard tracing and waveform tests.
It contains an APB-style register block, two parameterized FIFOs, a multi-cycle
packet FSM, a helper function, four generated telemetry lanes, interrupt
aggregation, backpressure, arrays, parameters, and SVA.

From the repository root:

```sh
python3 scripts/yard.py build examples/complex_soc/yard.json --simulate
```

Then open `examples/complex_soc/yard.json` in Yard. Useful trace starting points:

- `complex_soc_tb.dut.u_packet_engine.transformed_word`
- `complex_soc_tb.dut.engine_data`
- `complex_soc_tb.dut.u_telemetry.telemetry_sum`
- `complex_soc_tb.dut.u_irq.pending`
- `complex_soc_tb.dut.u_ingress_fifo.level`
- `complex_soc_tb.dut.u_telemetry.generated_lanes[2].u_monitor.event_count`
