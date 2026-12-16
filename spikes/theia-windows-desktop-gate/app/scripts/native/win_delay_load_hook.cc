/*
 * Standard node-gyp Windows delay-load hook, with a fixed host binary name.
 *
 * When an addon delay-loads `node.exe` (the name recorded in node.lib), this
 * hook returns a handle to the current process image instead. That is what
 * lets the same addon work when the host executable is `electron.exe`.
 *
 * Source shape mirrors node-gyp/src/win_delay_load_hook.cc.
 */
#ifdef _MSC_VER

#pragma managed(push, off)

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif

#include <windows.h>
#include <delayimp.h>
#include <string.h>

static FARPROC WINAPI load_exe_hook(unsigned int event, DelayLoadInfo* info) {
    HMODULE module;
    if (event != dliNotePreLoadLibrary) {
        return NULL;
    }
    if (_stricmp(info->szDll, "node.exe") != 0) {
        return NULL;
    }
    module = GetModuleHandle(TEXT("libnode.dll"));
    if (module == NULL) {
        module = GetModuleHandle(NULL);
    }
    return (FARPROC) module;
}

decltype(__pfnDliNotifyHook2) __pfnDliNotifyHook2 = load_exe_hook;

#pragma managed(pop)

#endif
