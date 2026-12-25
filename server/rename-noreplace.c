/* Two things Node has no call for: a rename that never replaces (the host's
 * exclusive operation, not a check followed by a replacing rename), and giving
 * a new file the access list of the one it is to replace. Node-API keeps this
 * binding usable across the Node versions supported by the daemon. */
#if defined(__linux__)
#define _GNU_SOURCE
#elif defined(__APPLE__)
#define _DARWIN_C_SOURCE
#endif
#include <node_api.h>
#include <uv.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdio.h>
#include <string.h>
#ifdef __linux__
#include <linux/fs.h>
#include <sys/syscall.h>
#include <sys/xattr.h>
#include <unistd.h>
#endif

static napi_value rename_exclusive(napi_env env, napi_callback_info info) {
    napi_value args[2], result;
    size_t argc = 2;
    char paths[2][PATH_MAX];
    int err = 0;
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc != 2) goto invalid;
    for (size_t i = 0; i < 2; i++) {
        size_t length, copied;
        if (napi_get_value_string_utf8(env, args[i], NULL, 0, &length) != napi_ok) goto invalid;
        if (length >= PATH_MAX) { err = UV_ENAMETOOLONG; break; }
        if (napi_get_value_string_utf8(env, args[i], paths[i], PATH_MAX, &copied) != napi_ok || copied != length ||
            !length || strlen(paths[i]) != length) goto invalid;
    }
    if (!err) {
#if defined(__linux__) && defined(SYS_renameat2)
        if (syscall(SYS_renameat2, AT_FDCWD, paths[0], AT_FDCWD, paths[1], RENAME_NOREPLACE)) err = uv_translate_sys_error(errno);
#elif defined(__APPLE__)
        if (renamex_np(paths[0], paths[1], RENAME_EXCL)) err = uv_translate_sys_error(errno);
#else
        err = UV_ENOSYS;
#endif
    }
    if (err) napi_create_string_utf8(env, uv_err_name(err), NAPI_AUTO_LENGTH, &result);
    else napi_get_undefined(env, &result);
    return result;
invalid:
    napi_throw_type_error(env, NULL, "expected two nonempty paths without embedded NUL");
    return NULL;
}

/* access(path, fd): FD gets PATH's access list, or none when PATH has none. */
static napi_value keep_access(napi_env env, napi_callback_info info) {
    napi_value args[2], result;
    size_t argc = 2, length, copied;
    char path[PATH_MAX];
    int32_t fd;
    int err = 0;
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc != 2 ||
        napi_get_value_string_utf8(env, args[0], NULL, 0, &length) != napi_ok ||
        napi_get_value_int32(env, args[1], &fd) != napi_ok) goto invalid;
    if (length >= PATH_MAX) err = UV_ENAMETOOLONG;
    else if (napi_get_value_string_utf8(env, args[0], path, PATH_MAX, &copied) != napi_ok || copied != length ||
             !length || strlen(path) != length) goto invalid;
#ifdef __linux__
    if (!err) {
        static const char name[] = "system.posix_acl_access";
        char list[65536]; /* the kernel's limit */
        ssize_t n = lgetxattr(path, name, list, sizeof list);
        if (n >= 0) { if (fsetxattr(fd, name, list, (size_t)n, 0)) err = uv_translate_sys_error(errno); }
        else if (errno != ENODATA && errno != EOPNOTSUPP) err = uv_translate_sys_error(errno);
        else if (fremovexattr(fd, name) && errno != ENODATA && errno != EOPNOTSUPP) err = uv_translate_sys_error(errno);
    }
#endif
    if (err) napi_create_string_utf8(env, uv_err_name(err), NAPI_AUTO_LENGTH, &result);
    else napi_get_undefined(env, &result);
    return result;
invalid:
    napi_throw_type_error(env, NULL, "expected a nonempty path without embedded NUL and a descriptor");
    return NULL;
}

NAPI_MODULE_INIT() {
    napi_value fn;
    if (napi_create_function(env, "rename", NAPI_AUTO_LENGTH, rename_exclusive, NULL, &fn) != napi_ok ||
        napi_set_named_property(env, exports, "rename", fn) != napi_ok ||
        napi_create_function(env, "access", NAPI_AUTO_LENGTH, keep_access, NULL, &fn) != napi_ok ||
        napi_set_named_property(env, exports, "access", fn) != napi_ok) return NULL;
    return exports;
}
