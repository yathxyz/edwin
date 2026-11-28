#ifndef EDWIN_MODULE_H
#define EDWIN_MODULE_H

#include <stddef.h>
#include <stdint.h>

#ifdef _WIN32
# define EDWIN_MODULE_EXPORT __declspec(dllexport)
#else
# define EDWIN_MODULE_EXPORT __attribute__((visibility("default")))
#endif

#ifdef __cplusplus
extern "C" {
#endif

#define EDWIN_MODULE_ABI_VERSION UINT32_C(1)
#define EDWIN_VALUE_INVALID UINT64_C(0)
#define EDWIN_ARITY_REST (-1)

/* Tokens, not Scheme addresses. Locals expire when their callback returns.
   Use only the current callback's env and argv, on its thread, including on reentry. */
typedef uint64_t edwin_value;
typedef struct edwin_env edwin_env;
typedef edwin_value (*edwin_primitive)(edwin_env *, size_t argc, const edwin_value *argv, void *data);
typedef void (*edwin_finalizer)(void *ptr);

struct edwin_env {
    size_t size;
    uint32_t abi_version;
    void *private_data;  /* Reserved for Edwin. */

    /* Getters with an out parameter return 1 on success, 0 on error. */
    edwin_value (*make_integer)(edwin_env *, int64_t);
    int (*get_integer)(edwin_env *, edwin_value, int64_t *out);
    edwin_value (*make_float)(edwin_env *, double);
    int (*get_float)(edwin_env *, edwin_value, double *out);
    edwin_value (*make_boolean)(edwin_env *, int);
    int (*get_boolean)(edwin_env *, edwin_value, int *out);

    /* UTF-8 byte counts, no trailing NUL. Copies return the required length, or SIZE_MAX on error.
       A NULL or short output buffer queries length without copying. */
    edwin_value (*make_string)(edwin_env *, const char *, size_t);
    size_t (*copy_string)(edwin_env *, edwin_value, char *out, size_t capacity);
    edwin_value (*intern)(edwin_env *, const char *, size_t);
    size_t (*symbol_name)(edwin_env *, edwin_value, char *out, size_t capacity);

    edwin_value (*nil)(edwin_env *);
    int (*is_nil)(edwin_env *, edwin_value);
    edwin_value (*cons)(edwin_env *, edwin_value car, edwin_value cdr);
    edwin_value (*car)(edwin_env *, edwin_value);
    edwin_value (*cdr)(edwin_env *, edwin_value);
    edwin_value (*make_vector)(edwin_env *, size_t, const edwin_value *);
    size_t (*vector_length)(edwin_env *, edwin_value);  /* SIZE_MAX on error. */
    edwin_value (*vector_ref)(edwin_env *, edwin_value, size_t index);

    /* Successful construction transfers finalization to Edwin. The finalizer may be NULL. */
    edwin_value (*make_user_ptr)(edwin_env *, void *, edwin_finalizer);
    int (*get_user_ptr)(edwin_env *, edwin_value, void **out);
    edwin_value (*funcall)(edwin_env *, edwin_value procedure, size_t argc, const edwin_value *argv);

    /* First error wins. Edwin raises it after the module returns; subsequent env operations fail. */
    void (*signal_error)(edwin_env *, const char *message);
    /* Init only. max may be EDWIN_ARITY_REST; name and doc are NUL-terminated UTF-8. */
    int (*define_primitive)(edwin_env *, const char *name, int32_t min, int32_t max,
                            const char *doc, edwin_primitive, void *data);
    edwin_value (*make_global_ref)(edwin_env *, edwin_value);
    void (*free_global_ref)(edwin_env *, edwin_value);
};

/* Inside init, the module must check the version and size of the prefix it uses. */
#define EDWIN_ENV_HAS(env, member) \
    ((env)->size >= offsetof(edwin_env, member) + sizeof((env)->member) && \
     (env)->abi_version == EDWIN_MODULE_ABI_VERSION)

/* Use EDWIN_MODULE_VERSION once in the library; init returns zero on success.
   Module paths must be valid UTF-8. Rust modules must catch their own panics in
   init, primitives, and finalizers; an uncaught panic at the C boundary aborts Edwin. */
EDWIN_MODULE_EXPORT extern const uint32_t edwin_module_abi_version;
#define EDWIN_MODULE_VERSION \
    EDWIN_MODULE_EXPORT const uint32_t edwin_module_abi_version = EDWIN_MODULE_ABI_VERSION
EDWIN_MODULE_EXPORT int edwin_module_init(edwin_env *);

#ifdef __cplusplus
}
#endif
#endif
