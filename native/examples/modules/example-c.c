#include "edwin-module.h"

#include <stdlib.h>
#include <string.h>

EDWIN_MODULE_VERSION;

static edwin_value add(edwin_env *env, size_t argc, const edwin_value *argv, void *data) {
    int64_t a, b;
    (void)argc;
    (void)data;
    if (!env->get_integer(env, argv[0], &a) || !env->get_integer(env, argv[1], &b))
        return 0;
    if ((b > 0 && a > INT64_MAX - b) || (b < 0 && a < INT64_MIN - b)) {
        env->signal_error(env, "example-c-add: signed 64-bit integer overflow");
        return 0;
    }
    return env->make_integer(env, a + b);
}

static edwin_value reverse(edwin_env *env, size_t argc, const edwin_value *argv, void *data) {
    size_t len = env->copy_string(env, argv[0], NULL, 0);
    (void)argc;
    (void)data;
    if (len == SIZE_MAX) return 0;
    if (len == 0) return env->make_string(env, "", 0);

    char *text = malloc(len);
    if (!text) {
        env->signal_error(env, "example-c-reverse: allocation failed");
        return 0;
    }
    if (env->copy_string(env, argv[0], text, len) == SIZE_MAX) {
        free(text);
        return 0;
    }
    // Reversing each code point's bytes first means reversing the whole string
    // restores the byte order inside each code point (not each grapheme cluster).
    for (size_t start = 0; start < len;) {
        size_t end = start + 1;
        while (end < len && ((unsigned char)text[end] & 0xc0) == 0x80) ++end;
        for (size_t i = start, j = end - 1; i < j; ++i, --j) {
            char byte = text[i]; text[i] = text[j]; text[j] = byte;
        }
        start = end;
    }
    for (size_t i = 0, j = len - 1; i < j; ++i, --j) {
        char byte = text[i]; text[i] = text[j]; text[j] = byte;
    }
    edwin_value result = env->make_string(env, text, len);
    free(text);
    return result;
}

EDWIN_MODULE_EXPORT int edwin_module_init(edwin_env *env) {
    if (!EDWIN_ENV_HAS(env, define_primitive)) return 1;
    if (!env->define_primitive(env, "example-c-add", 2, 2,
                               "Add two signed 64-bit exact integers.", add, NULL) ||
        !env->define_primitive(env, "example-c-reverse", 1, 1,
                               "Reverse the Unicode code points of TEXT.", reverse, NULL))
        return 1;
    return 0;
}
