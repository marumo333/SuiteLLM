// reads a GGUF with the ggml C reader and prints each tensor's type, shape and size
#include "ggml.h"
#include "gguf.h"
#include <cstdio>
int main(int argc, char ** argv) {
    ggml_context * meta = nullptr;
    gguf_init_params p = { true, &meta };
    gguf_context * g = gguf_init_from_file(argv[1], p);
    if (!g) { fprintf(stderr, "gguf_init_from_file failed\n"); return 1; }
    for (int64_t i = 0; i < gguf_get_n_tensors(g); ++i) {
        ggml_tensor * t = ggml_get_tensor(meta, gguf_get_tensor_name(g, i));
        printf("%s %s %lld %lld %lld %zu\n", t->name, ggml_type_name(t->type), (long long) t->ne[0], (long long) t->ne[1], (long long) t->ne[2], ggml_nbytes(t));
    }
    gguf_free(g);
    return 0;
}
