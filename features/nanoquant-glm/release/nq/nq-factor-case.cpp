// NanoQuant factor check: runs the same ops as llm_graph_context::build_lora_mm_id for an expert weight
// with NanoQuant factors (get_rows s2 -> mul -> mul_mat_id V -> mul_mat_id U) on the ggml CPU backend.
// usage: nq-factor-case <case.bin> <out.f32> [n_threads]
#include "ggml.h"
#include "ggml-cpu.h"

#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <vector>

int main(int argc, char ** argv) {
    if (argc < 3) {
        fprintf(stderr, "usage: %s case.bin out.f32 [n_threads]\n", argv[0]);
        return 1;
    }
    const int n_threads = argc > 3 ? atoi(argv[3]) : 4;
    FILE * f = fopen(argv[1], "rb");
    if (!f) { perror("open"); return 1; }
    int32_t h[6];
    if (fread(h, sizeof(h), 1, f) != 1) { return 1; }
    const int64_t n_in = h[0], rank = h[1], n_out = h[2], n_exp = h[3], n_used = h[4], n_tok = h[5];

    ggml_init_params ip = { (size_t) 512*1024*1024, nullptr, false };
    ggml_context * ctx = ggml_init(ip);

    ggml_tensor * v   = ggml_new_tensor_3d(ctx, GGML_TYPE_Q1_0, n_in, rank, n_exp);
    ggml_tensor * u   = ggml_new_tensor_3d(ctx, GGML_TYPE_Q1_0, rank, n_out, n_exp);
    ggml_tensor * s2t = ggml_new_tensor_2d(ctx, GGML_TYPE_F16, n_in, n_exp);
    ggml_tensor * cur = ggml_new_tensor_3d(ctx, GGML_TYPE_F32, n_in, 1, n_tok);
    ggml_tensor * ids = ggml_new_tensor_2d(ctx, GGML_TYPE_I32, n_used, n_tok);

    auto rd = [&](ggml_tensor * t) {
        if (fread(t->data, 1, ggml_nbytes(t), f) != ggml_nbytes(t)) { fprintf(stderr, "short read %s\n", t->name); exit(1); }
    };
    rd(v); rd(u); rd(s2t); rd(cur); rd(ids);
    fclose(f);

    // same as the NanoQuant branch of build_lora_mm_id
    ggml_tensor * ids_flat = ggml_reshape_1d(ctx, ggml_cont(ctx, ids), ggml_nelements(ids));
    ggml_tensor * s2 = ggml_get_rows(ctx, s2t, ids_flat);
    s2 = ggml_reshape_3d(ctx, s2, s2->ne[0], ids->ne[0], ids->ne[1]);
    ggml_tensor * x = ggml_mul(ctx, s2, cur);
    ggml_tensor * hh = ggml_mul_mat_id(ctx, v, x, ids);
    ggml_tensor * y = ggml_mul_mat_id(ctx, u, hh, ids);

    ggml_cgraph * gf = ggml_new_graph(ctx);
    ggml_build_forward_expand(gf, y);
    if (ggml_graph_compute_with_ctx(ctx, gf, n_threads) != GGML_STATUS_SUCCESS) { fprintf(stderr, "compute failed\n"); return 1; }

    FILE * o = fopen(argv[2], "wb");
    fwrite(y->data, 1, ggml_nbytes(y), o);
    fclose(o);
    printf("y ne = %lld %lld %lld, type %s\n", (long long) y->ne[0], (long long) y->ne[1], (long long) y->ne[2], ggml_type_name(y->type));
    ggml_free(ctx);
    return 0;
}
