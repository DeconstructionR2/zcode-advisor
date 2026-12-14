// Windows x64, no CRT. Only the MCP startup helper needs to change ACLs.
#define _WIN32_WINNT 0x0a00
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <sddl.h>

#define CAP 32768
#define MAX_FRAME (16u * 1024 * 1024)
#define PIPE_FLAGS (SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION)
#define PIPE_PREFIX L"\\\\.\\pipe\\zcode-advisor-v1-"
#define DIR L"\\relay\\"
#define EXT L".ipc"
#define ID_LEN 32

// Discovery filename = random pipe suffix. Neither credential is in the name.
typedef struct {
    DWORD pid;
    BYTE client[32], server[32];
} Credentials;

static WCHAR path[CAP], pipeName[96] = PIPE_PREFIX;
static DWORD base;
static HANDLE input, output;
static BYTE frame[MAX_FRAME + 4];

static BOOL readAll(HANDLE file, BYTE *dst, DWORD size) {
    while (size) {
        DWORD n;
        if (!ReadFile(file, dst, size, &n, NULL) || !n) return FALSE;
        dst += n;
        size -= n;
    }
    return TRUE;
}

// A pipe may accept less than asked for. A short write would truncate the reply.
static BOOL writeAll(HANDLE file, const BYTE *src, DWORD size) {
    while (size) {
        DWORD n;
        if (!WriteFile(file, src, size, &n, NULL) || !n) return FALSE;
        src += n;
        size -= n;
    }
    return TRUE;
}

static BOOL setNames(const WCHAR *id) {
    for (int i = 0; i < ID_LEN; ++i) {
        WCHAR c = id[i];
        if (!(c >= L'0' && c <= L'9') && !(c >= L'a' && c <= L'f')) return FALSE;
        pipeName[ARRAYSIZE(PIPE_PREFIX)-1+i] = c;
        path[base+i] = c;
    }
    lstrcpyW(path + base + ID_LEN, EXT);
    return TRUE;
}

static BOOL sameServer(HANDLE pipe, DWORD pid) {
    ULONG actual;
    return GetNamedPipeServerProcessId(pipe, &actual) && actual == pid;
}

// Node's mode:0600 does not install an NTFS DACL. Set an explicit, protected
// current-user ACL before publishing anything. Reject network logons as well.
// Loading advapi32 on every short-lived invocation costs several milliseconds.
// Resolve only the helper's APIs, from System32, when publishing a new server.
#define LOAD(fn) __typeof__(&fn) p##fn = (void *)GetProcAddress(adv, #fn); if (!p##fn) return FALSE
static PSECURITY_DESCRIPTOR privateACL(HMODULE adv) {
    LOAD(OpenProcessToken);
    LOAD(GetTokenInformation);
    LOAD(ConvertSidToStringSidW);
    LOAD(ConvertStringSecurityDescriptorToSecurityDescriptorW);
    HANDLE token;
    BYTE user[sizeof(TOKEN_USER) + SECURITY_MAX_SID_SIZE];
    DWORD size;
    WCHAR *sid, acl[256];
    PSECURITY_DESCRIPTOR sd;
    if (!pOpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token) ||
        !pGetTokenInformation(token, TokenUser, user, sizeof(user), &size) ||
        !pConvertSidToStringSidW(((TOKEN_USER *)user)->User.Sid, &sid)) return NULL;
    lstrcpyW(acl, L"D:P(D;;GA;;;NU)(A;;GA;;;");
    lstrcatW(acl, sid);
    lstrcatW(acl, L")");
    if (!pConvertStringSecurityDescriptorToSecurityDescriptorW(acl, SDDL_REVISION_1, &sd, NULL)) return NULL;
    return sd;
}

// Called once by startRelay, never with hook data. The startup record arrives
// over inherited stdin, not argv, the environment, or a staging file.
static BOOL publish(void) {
    WCHAR id[ID_LEN];
    Credentials auth;
    if (!readAll(input, (BYTE *)id, sizeof(id)) || !setNames(id) ||
        !readAll(input, (BYTE *)&auth, sizeof(auth))) return FALSE;
    HMODULE adv = LoadLibraryExW(L"advapi32.dll", NULL, LOAD_LIBRARY_SEARCH_SYSTEM32);
    if (!adv) return FALSE;
    LOAD(SetKernelObjectSecurity);
    SECURITY_ATTRIBUTES sa = { sizeof(sa), privateACL(adv), FALSE };
    if (!sa.lpSecurityDescriptor) return FALSE;
    HANDLE pipe = CreateFileW(pipeName, WRITE_DAC | FILE_READ_ATTRIBUTES, 0, NULL, OPEN_EXISTING, PIPE_FLAGS, NULL);
    if (pipe == INVALID_HANDLE_VALUE || !sameServer(pipe, auth.pid) ||
        !pSetKernelObjectSecurity(pipe, DACL_SECURITY_INFORMATION, sa.lpSecurityDescriptor)) return FALSE;
    CloseHandle(pipe);
    path[base-1] = 0;
    if (!CreateDirectoryW(path, &sa)) {
        if (GetLastError() != ERROR_ALREADY_EXISTS) return FALSE;
        // A directory made earlier keeps whatever ACL it was given. Protect it
        // too before the credentials file is created inside. Only a plain
        // directory qualifies: a reparse point or an ordinary file in its place
        // is never opened, let alone changed.
        DWORD attrs = GetFileAttributesW(path);
        if (attrs == INVALID_FILE_ATTRIBUTES || (attrs & FILE_ATTRIBUTE_REPARSE_POINT) ||
            !(attrs & FILE_ATTRIBUTE_DIRECTORY)) return FALSE;
        HANDLE dir = CreateFileW(path, WRITE_DAC, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL,
                                 OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, NULL);
        if (dir == INVALID_HANDLE_VALUE) return FALSE;
        BOOL applied = pSetKernelObjectSecurity(dir, DACL_SECURITY_INFORMATION, sa.lpSecurityDescriptor);
        CloseHandle(dir);
        if (!applied) return FALSE;
    }
    if (GetFileAttributesW(path) & FILE_ATTRIBUTE_REPARSE_POINT) return FALSE;
    path[base-1] = L'\\';
    HANDLE file = CreateFileW(path, GENERIC_WRITE, 0, &sa, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, NULL);
    if (file == INVALID_HANDLE_VALUE) return FALSE;
    DWORD n;
    BOOL ok = WriteFile(file, &auth, sizeof(auth), &n, NULL) && n == sizeof(auth);
    CloseHandle(file);
    if (!ok) DeleteFileW(path);
    return ok;
}

static BOOL transfer(HANDLE pipe, BOOL send, BYTE *buf, DWORD size, ULONGLONG deadline) {
    // One outstanding operation per pipe: its handle doubles as the wait event.
    while (size) {
        OVERLAPPED op = {0};
        DWORD n;
        ULONGLONG now = GetTickCount64();
        if (now >= deadline) return FALSE;
        BOOL done = send ? WriteFile(pipe, buf, size, &n, &op) : ReadFile(pipe, buf, size, &n, &op);
        if (!done) {
            if (GetLastError() != ERROR_IO_PENDING) return FALSE;
            if (!GetOverlappedResultEx(pipe, &op, &n, (DWORD)(deadline-now), FALSE)) {
                CancelIoEx(pipe, &op);
                GetOverlappedResult(pipe, &op, &n, TRUE);
                return FALSE;
            }
        }
        if (!n) return FALSE;
        buf += n;
        size -= n;
    }
    return TRUE;
}

static HANDLE connectRelay(void) {
    WIN32_FIND_DATAW entry;
    lstrcpyW(path + base, L"*" EXT);
    HANDLE scan = FindFirstFileExW(path, FindExInfoBasic, &entry, FindExSearchNameMatch, NULL, 0);
    if (scan == INVALID_HANDLE_VALUE) return NULL;
    ULONGLONG deadline = GetTickCount64() + 750;
    HANDLE result = NULL;
    do {
        if (entry.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT) ||
            entry.nFileSizeHigh || entry.nFileSizeLow != sizeof(Credentials) ||
            lstrlenW(entry.cFileName) != ID_LEN + 4 || entry.cFileName[ID_LEN] != L'.' ||
            !setNames(entry.cFileName)) continue;
        HANDLE file = CreateFileW(path, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_DELETE, NULL,
                                  OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, NULL);
        if (file == INVALID_HANDLE_VALUE) continue;
        Credentials auth;
        BOOL ok = readAll(file, (BYTE *)&auth, sizeof(auth));
        CloseHandle(file);
        if (!ok) continue;
        HANDLE pipe = CreateFileW(pipeName, GENERIC_READ | GENERIC_WRITE, 0, NULL,
                                  OPEN_EXISTING, PIPE_FLAGS | FILE_FLAG_OVERLAPPED, NULL);
        if (pipe == INVALID_HANDLE_VALUE) continue;
        BYTE proof[32];
        if (sameServer(pipe, auth.pid) && transfer(pipe, TRUE, auth.client, 32, deadline) &&
            transfer(pipe, FALSE, proof, 32, deadline)) {
            BYTE diff = 0;
            for (int i = 0; i < 32; ++i) diff |= proof[i] ^ auth.server[i];
            if (!diff) { result = pipe; break; }
        }
        CloseHandle(pipe);
    } while (GetTickCount64() < deadline && FindNextFileW(scan, &entry));
    FindClose(scan);
    return result;
}

// From this point on never retry, even on a broken pipe: dispatch may have
// committed a step or launched a paid request before its reply was lost.
static BOOL submit(HANDLE pipe) {
    ULONGLONG deadline = GetTickCount64() + 599000;
    WCHAR session[257];
    DWORD count = GetEnvironmentVariableW(L"ZCODE_SESSION_ID", session, ARRAYSIZE(session));
    if (count >= ARRAYSIZE(session)) return FALSE;
    DWORD len = 0;
    for (; len < count; ++len) {
        if (session[len] < 32 || session[len] > 126) return FALSE;
        frame[4+len] = (BYTE)session[len];
    }
    frame[4+len++] = '\n';
    for (;;) {
        DWORD n;
        if (len == MAX_FRAME) return FALSE;
        if (!ReadFile(input, frame + 4 + len, min(65536, MAX_FRAME - len), &n, NULL)) {
            if (GetLastError() != ERROR_BROKEN_PIPE) return FALSE;
            break;
        }
        if (!n) break;
        len += n;
    }
    // Each direction carries one little-endian uint32 length and one body.
    for (int i = 0; i < 4; ++i) frame[i] = (BYTE)(len >> (i * 8));
    if (!transfer(pipe, TRUE, frame, len+4, deadline) ||
        !transfer(pipe, FALSE, (BYTE *)&len, 4, deadline) || !len || len > MAX_FRAME ||
        !transfer(pipe, FALSE, frame, len, deadline)) return FALSE;
    return writeAll(output, frame, len);
}

// No server accepted the handshake. Pass the original, untouched stdin to
// the sibling CLI, without a shell. A killed relay must not orphan Node.
static DWORD fallback(void) {
    static WCHAR search[CAP], node[CAP], command[CAP];
    lstrcpyW(command, L"node --disable-warning=ExperimentalWarning \"");
    DWORD n = GetModuleFileNameW(NULL, path, CAP);
    if (!n || n >= CAP-80) return 1;
    while (n && path[n-1] != L'\\') --n;
    lstrcpyW(path+n, L"hook.mjs\"");
    lstrcatW(command, path);
    n = GetEnvironmentVariableW(L"PATH", search, CAP);
    if (!n || n >= CAP) return 1;
    n = SearchPathW(search, L"node.exe", NULL, CAP, node, NULL);
    if (!n || n >= CAP) return 1;
    HANDLE job = CreateJobObjectW(NULL, NULL);
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limit = {0};
    limit.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if (!job || !SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limit, sizeof(limit)) ||
        !AssignProcessToJobObject(job, GetCurrentProcess())) return 1;
    STARTUPINFOW si = { .cb = sizeof(si), .dwFlags = STARTF_USESTDHANDLES,
        .hStdInput = input, .hStdOutput = output, .hStdError = GetStdHandle(STD_ERROR_HANDLE) };
    SetHandleInformation(input, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
    SetHandleInformation(output, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
    SetHandleInformation(si.hStdError, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
    PROCESS_INFORMATION child;
    if (!CreateProcessW(node, command, NULL, NULL, TRUE, CREATE_NO_WINDOW, NULL, NULL, &si, &child)) return 1;
    DWORD code;
    if (WaitForSingleObject(child.hProcess, 599000) != WAIT_OBJECT_0 ||
        !GetExitCodeProcess(child.hProcess, &code)) return 1;
    return code;
}

void start(void) {
    input = GetStdHandle(STD_INPUT_HANDLE);
    output = GetStdHandle(STD_OUTPUT_HANDLE);
    const WCHAR *cmd = GetCommandLineW();
    if (*cmd == L'"') { ++cmd; while (*cmd && *cmd != L'"') ++cmd; if (*cmd) ++cmd; }
    else while (*cmd && *cmd != L' ') ++cmd;
    while (*cmd == L' ' || *cmd == L'\t') ++cmd;
    // A host may pad a fixed command line. Only the mode itself is compared.
    static const WCHAR mode[] = L"--publish";
    size_t len = lstrlenW(cmd);
    while (len && (cmd[len-1] == L' ' || cmd[len-1] == L'\t')) --len;
    BOOL setup = len == ARRAYSIZE(mode)-1;
    for (size_t i = 0; setup && i < len; ++i) setup = cmd[i] == mode[i];
    if (len && !setup) ExitProcess(1);
    base = GetEnvironmentVariableW(L"ZCODE_PLUGIN_DATA", path, CAP);
    if (base && base < CAP-64 && path[1] == L':' && (path[2] == L'\\' || path[2] == L'/')) {
        lstrcpyW(path + base, DIR);
        base += ARRAYSIZE(DIR)-1;
        if (setup) ExitProcess(publish() ? 0 : 1);
        HANDLE pipe = connectRelay();
        if (pipe) ExitProcess(submit(pipe) ? 0 : 1);
    }
    ExitProcess(setup ? 1 : fallback());
}
