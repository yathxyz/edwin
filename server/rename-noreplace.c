/* Node's rename always allows replacement. Expose just the host's exclusive
 * operation, never a check followed by a replacing rename. Node-API keeps this
 * binding usable across the Node versions supported by the daemon. */
#if defined(__linux__)
#define _GNU_SOURCE
#elif defined(__APPLE__)
#define _DARWIN_C_SOURCE
#endif
#include <node_api.h>
#include <uv.h>
#ifdef _WIN32
#include <windows.h>
#include <wchar.h>
#define PATH_CAP 32768
#define path_char char16_t
#define get_path napi_get_value_string_utf16
#define path_length(s) wcslen((const wchar_t *)(s))
#else
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdio.h>
#include <string.h>
#ifdef __linux__
#include <linux/fs.h>
#include <sys/syscall.h>
#include <unistd.h>
#endif
#define PATH_CAP PATH_MAX
#define path_char char
#define get_path napi_get_value_string_utf8
#define path_length(s) strlen(s)
#endif

static napi_value rename_exclusive(napi_env env, napi_callback_info info) {
    napi_value args[2], result;
    size_t argc = 2;
    path_char paths[2][PATH_CAP];
    int err = 0;
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc != 2) goto invalid;
    for (size_t i = 0; i < 2; i++) {
        size_t length, copied;
        if (get_path(env, args[i], NULL, 0, &length) != napi_ok) goto invalid;
        if (length >= PATH_CAP) { err = UV_ENAMETOOLONG; break; }
        if (get_path(env, args[i], paths[i], PATH_CAP, &copied) != napi_ok || copied != length ||
            !length || path_length(paths[i]) != length) goto invalid;
    }
    if (!err) {
#if defined(__linux__) && defined(SYS_renameat2)
        if (syscall(SYS_renameat2, AT_FDCWD, paths[0], AT_FDCWD, paths[1], RENAME_NOREPLACE)) err = uv_translate_sys_error(errno);
#elif defined(__APPLE__)
        if (renamex_np(paths[0], paths[1], RENAME_EXCL)) err = uv_translate_sys_error(errno);
#elif defined(_WIN32)
        if (!MoveFileExW((LPCWSTR)paths[0], (LPCWSTR)paths[1], 0)) err = uv_translate_sys_error(GetLastError());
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

NAPI_MODULE_INIT() {
    napi_value fn;
    if (napi_create_function(env, "rename", NAPI_AUTO_LENGTH, rename_exclusive, NULL, &fn) != napi_ok ||
        napi_set_named_property(env, exports, "rename", fn) != napi_ok) return NULL;
    return exports;
}
