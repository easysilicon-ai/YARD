// Deterministic APB register workload for the real PULP SPI master IP.
#include "Vyard_model.h"
#include "verilated.h"
#include "verilated_fst_c.h"
#include <cstdio>
#include <memory>
int main(int argc, char** argv) {
    auto ctx = std::make_unique<VerilatedContext>(); ctx->commandArgs(argc,argv); ctx->traceEverOn(true);
    auto top = std::make_unique<Vyard_model>(ctx.get()); auto wave = std::make_unique<VerilatedFstC>();
    top->trace(wave.get(),99); wave->open("wave.fst");
    auto tick = [&](){ for(int phase=0;phase<2;++phase){top->HCLK=phase;top->eval();wave->dump(ctx->time());ctx->timeInc(5);} };
    top->HRESETn=0;for(int i=0;i<10;++i)tick();top->HRESETn=1;tick();
    unsigned random=0x13579bdf;
    for(unsigned i=0;i<50000;++i){
        random ^= random << 13;random ^= random >> 17;random ^= random << 5;
        top->PSEL=1;top->PENABLE=0;top->PWRITE=1;top->PADDR=8;top->PWDATA=random;tick();
        top->PENABLE=1;tick();top->PENABLE=0;top->PWRITE=0;tick();
        if(top->PRDATA != random){std::fprintf(stderr,"SPI register readback mismatch\n");return 1;}
        top->PENABLE=1;tick();top->PSEL=0;top->PENABLE=0;tick();
    }
    top->final();wave->close();std::puts("YARD_SPI_PASS: 50000 APB command register readbacks");return 0;
}
