#include "edwin-module.h"

#ifdef EDWIN_TEST_WRONG_ABI
EDWIN_MODULE_EXPORT const uint32_t edwin_module_abi_version = EDWIN_MODULE_ABI_VERSION + 1;
EDWIN_MODULE_EXPORT int edwin_module_init(edwin_env *env) {
    env->signal_error(env, "wrong ABI reached init");
    return 1;
}
#else
EDWIN_MODULE_VERSION;
static int finalized;

EDWIN_MODULE_EXPORT int rejected_module_finalized_count(void) {
    return finalized;
}

static void finalize(void *data) {
    (void)data;
    ++finalized;
}

static edwin_value unpublished(edwin_env *env, size_t argc, const edwin_value *argv, void *data) {
    (void)argc;
    (void)argv;
    (void)data;
    return env->make_boolean(env, 1);
}
EDWIN_MODULE_EXPORT int edwin_module_init(edwin_env *env) {
    if (!EDWIN_ENV_HAS(env, make_global_ref)) return 1;
    env->define_primitive(env, "rejected-module-primitive", 0, 0, "Unpublished.", unpublished, NULL);
    edwin_value pointer = env->make_user_ptr(env, NULL, finalize);
    if (!env->make_global_ref(env, pointer)) return 1;
#ifdef EDWIN_TEST_FAILED_STATUS
    return 17;
#else
    static const char observer[] = "rejected-module-throw";
    env->funcall(env, env->intern(env, observer, sizeof(observer) - 1), 0, NULL);
    env->signal_error(env, "deliberately failed init"); /* Ignored if Scheme already threw. */
    return 0; /* The pending error is sufficient to reject the load. */
#endif
}
#endif
