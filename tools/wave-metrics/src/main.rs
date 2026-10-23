use std::{collections::HashSet, time::Instant};
fn main() {
    let path = std::env::args()
        .nth(1)
        .expect("usage: yard-wave-metrics wave.fst");
    let start = Instant::now();
    let mut wave = wellen::simple::read(&path).expect("read waveform");
    let header_body_ms = start.elapsed().as_secs_f64() * 1000.0;
    let variables = wave.hierarchy().all_vars().count();
    let ids: Vec<_> = wave
        .hierarchy()
        .all_vars()
        .map(|v| wave.hierarchy()[v].signal_ref())
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    wave.load_signals(&ids);
    let changes: usize = ids
        .iter()
        .map(|id| wave.get_signal(*id).unwrap().iter_changes().count())
        .sum();
    let memory: usize = ids
        .iter()
        .map(|id| wave.get_signal(*id).unwrap().size_in_memory())
        .sum();
    println!(
        "{}",
        serde_json::json!({"path":path,"variables":variables,"uniqueSignals":ids.len(),"timestamps":wave.time_table().len(),"lastTick":wave.time_table().last().map(|t|t.to_string()),"changesIncludingInitialValues":changes,"decodedSignalBytes":memory,"headerBodyMs":header_body_ms,"allSignalsMs":start.elapsed().as_secs_f64()*1000.0})
    );
}
