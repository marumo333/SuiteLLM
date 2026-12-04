// NanoQuant check: per-token log-probabilities of a token sequence, by prefill (one batch) and by decode (one token at a time).
// The tokens come from the PyTorch side (int32 file), so both sides score the same ids.
// usage: nq-logprob <model.gguf> <tokens.i32> <out prefix> [n_threads] [n_gpu_layers] [use_mmap] [cpu_moe] [moe_cache_mib] [decode] [n_ubatch]
// writes <out prefix>.prefill.f64 and <out prefix>.decode.f64: logprob of token i+1 given tokens 0..i, i = 0..n-2
// and <out prefix>.timing.json: load, prefill and decode seconds and tokens per second
#include "llama.h"
#include "ggml-cpu.h"

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <string>
#include <vector>

static double logprob_of(const float * logits, int n_vocab, int target) {
    double mx = -INFINITY;
    for (int i = 0; i < n_vocab; ++i) mx = logits[i] > mx ? logits[i] : mx;
    double s = 0.0;
    for (int i = 0; i < n_vocab; ++i) s += std::exp((double) logits[i] - mx);
    return (double) logits[target] - mx - std::log(s);
}

static void write_f64(const std::string & path, const std::vector<double> & v) {
    FILE * f = fopen(path.c_str(), "wb");
    fwrite(v.data(), sizeof(double), v.size(), f);
    fclose(f);
}

// prefill only: writes the mean over the hc streams of the layer outputs "l_out-N" for the layers in the list
struct dump_state {
    std::vector<int> layers;
    std::string prefix;
};

static bool dump_cb(struct ggml_tensor * t, bool ask, void * user_data) {
    auto * st = (dump_state *) user_data;
    int il = -1;
    int n_read = 0;
    if (sscanf(t->name, "l_out-%d%n", &il, &n_read) != 1 || t->name[n_read] != '\0') {  // not the "(reshaped)" views
        return ask ? false : true;
    }
    bool want = false;
    for (int l : st->layers) want = want || l == il;
    if (ask) {
        return want;
    }
    if (!want || t->type != GGML_TYPE_F32) {
        return true;
    }
    // [n_embd, hc, n_tokens] (contiguous after the layer), mean over hc
    std::vector<float> buf(ggml_nelements(t));
    ggml_backend_tensor_get(t, buf.data(), 0, ggml_nbytes(t));
    const int64_t ne0 = t->ne[0], ne1 = t->ne[1], ne2 = t->ne[2];
    std::vector<float> mean(ne0 * ne2, 0.0f);
    for (int64_t k = 0; k < ne2; ++k)
        for (int64_t h = 0; h < ne1; ++h)
            for (int64_t i = 0; i < ne0; ++i)
                mean[k * ne0 + i] += buf[(k * ne1 + h) * ne0 + i] / (float) ne1;
    char name[64];
    snprintf(name, sizeof(name), ".layer%02d.f32", il);
    // one call per ubatch: append, and log the shape
    fprintf(stderr, "dump %s ne=[%lld,%lld,%lld,%lld]\n", t->name, (long long) t->ne[0], (long long) t->ne[1], (long long) t->ne[2], (long long) t->ne[3]);
    FILE * f = fopen((st->prefix + name).c_str(), "ab");
    fwrite(mean.data(), sizeof(float), mean.size(), f);
    fclose(f);
    return true;
}

static double now_s() {
    return std::chrono::duration<double>(std::chrono::steady_clock::now().time_since_epoch()).count();
}

int main(int argc, char ** argv) {
    if (argc < 4) {
        fprintf(stderr, "usage: %s model.gguf tokens.i32 out_prefix [n_threads] [n_gpu_layers] [use_mmap] [cpu_moe] [moe_cache_mib] [decode] [n_ubatch]\n", argv[0]);
        return 1;
    }
    const int  n_threads = argc > 4 ? atoi(argv[4]) : 4;
    const int  n_gpu     = argc > 5 ? atoi(argv[5]) : 0;
    const bool use_mmap  = argc > 6 ? atoi(argv[6]) != 0 : true;
    const bool cpu_moe   = argc > 7 ? atoi(argv[7]) != 0 : false;
    const long cache_mib = argc > 8 ? atol(argv[8]) : 0;
    const bool do_decode = argc > 9 ? atoi(argv[9]) != 0 : true;
    const int  n_ubatch  = argc > 10 ? atoi(argv[10]) : 0;
    dump_state dump;
    if (argc > 11 && argv[11][0] != '\0' && argv[11][0] != '-') {
        for (const char * s = argv[11]; *s; ) {
            dump.layers.push_back(atoi(s));
            while (*s && *s != ',') ++s;
            if (*s == ',') ++s;
        }
        dump.prefix = argv[3];
    }

    std::vector<llama_token> toks;
    // "<name>.multi.i32": several sequences, each as int32 length then the ids; prefill only, one context per sequence,
    // writes <out prefix>.multi.f64 with the logprobs of positions 1..len-1 of each sequence, one after another
    std::vector<std::vector<llama_token>> multi;
    {
        FILE * f = fopen(argv[2], "rb");
        if (!f) { perror("tokens"); return 1; }
        int32_t t;
        while (fread(&t, sizeof(t), 1, f) == 1) toks.push_back(t);
        fclose(f);
        const std::string tp = argv[2];
        if (tp.size() > 10 && tp.compare(tp.size() - 10, 10, ".multi.i32") == 0) {
            size_t i = 0;
            while (i < toks.size()) {
                const int32_t len = toks[i++];
                multi.emplace_back(toks.begin() + i, toks.begin() + i + len);
                i += len;
            }
            size_t mx = 0;
            for (auto & s : multi) mx = std::max(mx, s.size());
            toks.assign(toks.begin(), toks.begin() + mx);  // only to size the context
        }
    }
    const int n = (int) toks.size();
    const std::string p = argv[3];

    llama_backend_init();
    auto mp = llama_model_default_params();
    mp.n_gpu_layers = n_gpu;
    mp.load_mode = use_mmap ? LLAMA_LOAD_MODE_MMAP : LLAMA_LOAD_MODE_NONE;
    // --cpu-moe: the routed experts (and their NanoQuant factors, same name prefix) stay in host memory
    static llama_model_tensor_buft_override overrides[2];
    if (cpu_moe) {
        overrides[0] = { "\\.ffn_(up|down|gate|gate_up)_(ch|)exps", ggml_backend_cpu_buffer_type() };
        overrides[1] = { nullptr, nullptr };
        mp.tensor_buft_overrides = overrides;
    }
    const double t0 = now_s();
    llama_model * model = llama_model_load_from_file(argv[1], mp);
    if (!model) { fprintf(stderr, "load failed\n"); return 1; }
    const double t_load = now_s() - t0;
    const int n_vocab = llama_vocab_n_tokens(llama_model_get_vocab(model));

    auto cp = llama_context_default_params();
    cp.n_ctx = n + 8;
    cp.n_batch = n;
    cp.n_ubatch = n_ubatch > 0 ? n_ubatch : n;
    cp.n_threads = n_threads;
    cp.n_threads_batch = n_threads;
    cp.moe_cache_size = (size_t) cache_mib * 1024 * 1024;

    std::vector<double> pre(n - 1), dec(n - 1);
    double t_pre = 0.0, t_dec = 0.0;

    if (!multi.empty()) {
        std::vector<double> all;
        const double s = now_s();
        for (auto & seq : multi) {
            const int m = (int) seq.size();
            llama_context * ctx = llama_init_from_model(model, cp);
            llama_batch b = llama_batch_init(m, 0, 1);
            for (int i = 0; i < m; ++i) {
                b.token[i] = seq[i]; b.pos[i] = i; b.n_seq_id[i] = 1; b.seq_id[i][0] = 0; b.logits[i] = 1;
            }
            b.n_tokens = m;
            if (llama_decode(ctx, b) != 0) { fprintf(stderr, "multi prefill failed\n"); return 1; }
            for (int i = 0; i < m - 1; ++i) all.push_back(logprob_of(llama_get_logits_ith(ctx, i), n_vocab, seq[i + 1]));
            llama_batch_free(b);
            llama_free(ctx);
        }
        write_f64(p + ".multi.f64", all);
        printf("multi: %zu sequences, %.1fs\n", multi.size(), now_s() - s);
        llama_model_free(model);
        llama_backend_free();
        return 0;
    }

    // prefill
    {
        auto cpp = cp;
        if (!dump.layers.empty()) {
            cpp.cb_eval = dump_cb;
            cpp.cb_eval_user_data = &dump;
        }
        llama_context * ctx = llama_init_from_model(model, cpp);
        llama_batch b = llama_batch_init(n, 0, 1);
        for (int i = 0; i < n; ++i) {
            b.token[i] = toks[i]; b.pos[i] = i; b.n_seq_id[i] = 1; b.seq_id[i][0] = 0; b.logits[i] = 1;
        }
        b.n_tokens = n;
        const double s = now_s();
        if (llama_decode(ctx, b) != 0) { fprintf(stderr, "prefill failed\n"); return 1; }
        t_pre = now_s() - s;
        for (int i = 0; i < n - 1; ++i) pre[i] = logprob_of(llama_get_logits_ith(ctx, i), n_vocab, toks[i + 1]);
        llama_batch_free(b);
        llama_free(ctx);
        write_f64(p + ".prefill.f64", pre);
    }
    // decode
    if (do_decode) {
        llama_context * ctx = llama_init_from_model(model, cp);
        llama_batch b = llama_batch_init(1, 0, 1);
        const double s = now_s();
        for (int i = 0; i < n - 1; ++i) {
            b.token[0] = toks[i]; b.pos[0] = i; b.n_seq_id[0] = 1; b.seq_id[0][0] = 0; b.logits[0] = 1;
            b.n_tokens = 1;
            if (llama_decode(ctx, b) != 0) { fprintf(stderr, "decode failed at %d\n", i); return 1; }
            dec[i] = logprob_of(llama_get_logits_ith(ctx, 0), n_vocab, toks[i + 1]);
            if ((i + 1) % 64 == 0) { fprintf(stderr, "decode %d/%d %.1fs\n", i + 1, n - 1, now_s() - s); }
        }
        t_dec = now_s() - s;
        llama_batch_free(b);
        llama_free(ctx);
        write_f64(p + ".decode.f64", dec);
    }
    FILE * tf = fopen((p + ".timing.json").c_str(), "w");
    fprintf(tf, "{\"tokens\": %d, \"threads\": %d, \"nGpuLayers\": %d, \"mmap\": %d, \"cpuMoe\": %d, \"moeCacheMib\": %ld, "
                "\"loadSeconds\": %.3f, \"prefillSeconds\": %.3f, \"prefillTokPerSec\": %.3f, \"decodeSeconds\": %.3f, \"decodeTokPerSec\": %.3f}\n",
            n, n_threads, n_gpu, (int) use_mmap, (int) cpu_moe, cache_mib, t_load, t_pre, n / t_pre,
            t_dec, do_decode ? (n - 1) / t_dec : 0.0);
    fclose(tf);
    printf("tokens %d, vocab %d, load %.1fs, prefill %.1fs, decode %.1fs\n", n, n_vocab, t_load, t_pre, t_dec);
    llama_model_free(model);
    llama_backend_free();
    return 0;
}
