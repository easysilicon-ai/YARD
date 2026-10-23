// Drives the simulator's own timing scheduler and records FST for existing HDL tests.
#include "Vyard_model.h"
#include "verilated.h"
#include "verilated_fst_c.h"
#include <memory>
int main(int argc, char** argv) {
    auto context = std::make_unique<VerilatedContext>();
    context->commandArgs(argc, argv);
    context->traceEverOn(true);
    auto top = std::make_unique<Vyard_model>(context.get());
    auto trace = std::make_unique<VerilatedFstC>();
    top->trace(trace.get(), 99);
    trace->open("wave.fst");
    while (!context->gotFinish()) {
        top->eval();
        trace->dump(context->time());
        if (!top->eventsPending()) break;
        context->time(top->nextTimeSlot());
    }
    top->final(); trace->close();
    return 0;
}
