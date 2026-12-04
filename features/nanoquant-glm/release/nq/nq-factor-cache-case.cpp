// NanoQuant factor check with MoE-cache-like inputs, on the ggml CPU backend.
// The same ops as the NanoQuant branch of llm_graph_context::build_lora_mm_id:
//   direct: rows and matmul ids are the expert ids
//   cached: factors in banks (slot order, with a zero slot), rows and matmul ids are the slots
//   misses: host factors, s2 rows by the expert ids, matmul ids are the expert id for a miss and -1 for a hit
// checks that cached + misses == direct (exactly, as both compute the same dot products).
// usage: nq-factor-cache-case <case.bin> [n_threads]
#include "ggml.h"
#include "ggml-cpu.h"

#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <vector>

static ggml_tensor * nq_mm(ggml_context * ctx, ggml_tensor * v, ggml_tensor * u, ggml_tensor * s2_3d,
                           ggml_tensor * cur, ggml_tensor * row_ids, ggml_tensor * mm_ids) {
    ggml_tensor * s2_2d = ggml_reshape_2d(ctx, s2_3d, s2_3d->ne[0], s2_3d->ne[2]);
    ggml_tensor * ids_flat = ggml_reshape_1d(ctx, ggml_cont(ctx, row_ids), ggml_nelements(row_ids));
    ggml_tensor * s2 = ggml_get_rows(ctx, s2_2d, ids_flat);
    s2 = ggml_reshape_3d(ctx, s2, s2->ne[0], row_ids->ne[0], row_ids->ne[1]);
    ggml_tensor * x = ggml_mul(ctx, s2, cur);
    ggml_tensor * h = ggml_mul_mat_id(ctx, v, x, mm_ids);
    return ggml_mul_mat_id(ctx, u, h, mm_ids);
}

int main(int argc, char ** argv) {
    if (argc < 2) { fprintf(stderr, "usage: %s case.bin [n_threads]\n", argv[0]); return 1; }
    const int n_threads = argc > 2 ? atoi(argv[2]) : 4;
    FILE * f = fopen(argv[1], "rb");
    if (!f) { perror("open"); return 1; }
    int32_t h[6];
    if (fread(h, sizeof(h), 1, f) != 1) return 1;
    const int64_t n_in = h[0], rank = h[1], n_out = h[2], n_exp = h[3], n_used = h[4], n_tok = h[5];

    ggml_init_params ip = { (size_t) 1024*1024*1024, nullptr, false };
    ggml_context * ctx = ggml_init(ip);
    ggml_tensor * v   = ggml_new_tensor_3d(ctx, GGML_TYPE_Q1_0, n_in, rank, n_exp);
    ggml_tensor * u   = ggml_new_tensor_3d(ctx, GGML_TYPE_Q1_0, rank, n_out, n_exp);
    ggml_tensor * s2  = ggml_new_tensor_3d(ctx, GGML_TYPE_F16, n_in, 1, n_exp);
    ggml_tensor * cur = ggml_new_tensor_3d(ctx, GGML_TYPE_F32, n_in, 1, n_tok);
    ggml_tensor * ids = ggml_new_tensor_2d(ctx, GGML_TYPE_I32, n_used, n_tok);
    auto rd = [&](ggml_tensor * t) { if (fread(t->data, 1, ggml_nbytes(t), f) != ggml_nbytes(t)) { fprintf(stderr, "short read\n"); exit(1); } };
    rd(v); rd(u); rd(s2); rd(cur); rd(ids);
    fclose(f);

    // the cache holds the odd experts, in reverse order; slot n_cached is the zero slot
    std::vector<int32_t> cached_experts;
    for (int64_t e = n_exp - 1; e >= 0; --e) if (e % 2 == 1) cached_experts.push_back((int32_t) e);
    const int64_t n_cached = (int64_t) cached_experts.size();
    std::vector<int32_t> slot_of(n_exp, -1);
    for (int64_t s = 0; s < n_cached; ++s) slot_of[cached_experts[s]] = (int32_t) s;

    ggml_tensor * vb = ggml_new_tensor_3d(ctx, v->type,  v->ne[0],  v->ne[1],  n_cached + 1);
    ggml_tensor * ub = ggml_new_tensor_3d(ctx, u->type,  u->ne[0],  u->ne[1],  n_cached + 1);
    ggml_tensor * sb = ggml_new_tensor_3d(ctx, s2->type, s2->ne[0], s2->ne[1], n_cached + 1);
    for (ggml_tensor * b : { vb, ub, sb }) memset(b->data, 0, ggml_nbytes(b));
    for (int64_t s = 0; s < n_cached; ++s) {
        const int32_t e = cached_experts[s];
        memcpy((char *) vb->data + s*vb->nb[2], (char *) v->data  + e*v->nb[2],  v->nb[2]);
        memcpy((char *) ub->data + s*ub->nb[2], (char *) u->data  + e*u->nb[2],  u->nb[2]);
        memcpy((char *) sb->data + s*sb->nb[2], (char *) s2->data + e*s2->nb[2], s2->nb[2]);
    }
    ggml_tensor * slots   = ggml_new_tensor_2d(ctx, GGML_TYPE_I32, n_used, n_tok);
    ggml_tensor * cpu_ids = ggml_new_tensor_2d(ctx, GGML_TYPE_I32, n_used, n_tok);
    int n_hit = 0, n_miss = 0;
    for (int64_t i = 0; i < n_used*n_tok; ++i) {
        const int32_t e = ((int32_t *) ids->data)[i];
        const bool hit = slot_of[e] >= 0;
        ((int32_t *) slots->data)[i]   = hit ? slot_of[e] : (int32_t) n_cached; // a miss reads the zero slot
        ((int32_t *) cpu_ids->data)[i] = hit ? -1 : e;
        (hit ? n_hit : n_miss)++;
    }

    ggml_tensor * y_direct = nq_mm(ctx, v,  u,  s2, cur, ids,   ids);
    ggml_tensor * y_cached = nq_mm(ctx, vb, ub, sb, cur, slots, slots);
    ggml_tensor * y_miss   = nq_mm(ctx, v,  u,  s2, cur, ids,   cpu_ids);
    ggml_tensor * y_sum    = ggml_add(ctx, y_cached, y_miss);

    ggml_cgraph * gf = ggml_new_graph(ctx);
    ggml_build_forward_expand(gf, y_direct);
    ggml_build_forward_expand(gf, y_sum);
    if (ggml_graph_compute_with_ctx(ctx, gf, n_threads) != GGML_STATUS_SUCCESS) { fprintf(stderr, "compute failed\n"); return 1; }

    double max_abs = 0.0, max_ref = 0.0;
    for (int64_t i = 0; i < ggml_nelements(y_direct); ++i) {
        const double a = ((float *) y_direct->data)[i], b = ((float *) y_sum->data)[i];
        max_abs = std::fmax(max_abs, std::fabs(a - b));
        max_ref = std::fmax(max_ref, std::fabs(a));
    }
    printf("{\"hits\": %d, \"misses\": %d, \"maxAbsDiff\": %.9g, \"maxAbsRef\": %.6g}\n", n_hit, n_miss, max_abs, max_ref);
    ggml_free(ctx);
    return max_abs == 0.0 ? 0 : 2;
}
