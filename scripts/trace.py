import sys,re
root=sys.argv[1]
M='''
static void la_mark(const char *what, uint64_t n) {
    static FILE *f = NULL; static bool tried = false;
    if (!tried) { tried = true; char p[600]; DWORD k = GetEnvironmentVariableA("LA_TRACE", p, 580); if (k > 0 && k < 580) { strcat(p, SUFFIX); f = fopen(p, "w"); } }
    if (!f) return;
    FILETIME a, b, c, d, t; GetProcessTimes(GetCurrentProcess(), &a, &b, &c, &d); GetSystemTimePreciseAsFileTime(&t);
    uint64_t x = ((uint64_t)a.dwHighDateTime << 32) | a.dwLowDateTime, y = ((uint64_t)t.dwHighDateTime << 32) | t.dwLowDateTime;
    fprintf(f, "%9.3f %s %llu\\n", (double)(int64_t)(y - x) / 10000.0, what, (unsigned long long)n); fflush(f);
}
'''
def sub(p,prs,suffix,after):
    s=open(p,encoding='utf-8',newline='').read()
    crlf='\r\n' in s
    if crlf: s=s.replace('\r\n','\n')
    assert s.count(after)==1,after
    s=s.replace(after,after+M.replace('SUFFIX','"'+suffix+'"'))
    for a,b in prs:
        
        if s.count(a)!=1: sys.exit(f'{a!r} {s.count(a)}')
        s=s.replace(a,b)
    open(p,'w',encoding='utf-8',newline='').write(s)
sub(root+'/pkg/ui/win/d3d12_win.c',[
 ('    UINT dxgi_flags = g_debug_layer_on','    la_mark("factory", 0);\n    UINT dxgi_flags = g_debug_layer_on'),
 ('    D3D12_COMMAND_QUEUE_DESC qd = {','    la_mark("device made", s->is_warp);\n    D3D12_COMMAND_QUEUE_DESC qd = {'),
 ('        shared_destroy(s);\n        return NULL;\n    }\n    return s;\n}','        shared_destroy(s);\n        return NULL;\n    }\n    la_mark("pipelines made", 0);\n    return s;\n}'),
 ('    ID3D12Device *dev = g->shared->device;\n    uint32_t aligned_pitch','    ID3D12Device *dev = g->shared->device;\n    la_mark("upload", (uint64_t)w * h);\n    uint32_t aligned_pitch'),
 ('    g->copy_n++;\n','    g->copy_n++;\n    la_mark("upload end", g->copy_n);\n'),
 ('    submit_copies(g);\n    uint64_t sig','    la_mark("idle wait", g->copy_n);\n    submit_copies(g);\n    uint64_t sig'),
 ('        wait_fence_value(g, sig);\n    }\n}','        wait_fence_value(g, sig);\n    }\n    la_mark("idle wait end", 0);\n}'),
 ('    wait_fence_value(g, g->copy_fence);','    la_mark("copy wait", 0);\n    wait_fence_value(g, g->copy_fence);\n    la_mark("copy wait end", 0);'),
 ('    if (!g->swapchain) {\n        DXGI_SWAP','    la_mark("targets", pw);\n    if (!g->swapchain) {\n        DXGI_SWAP'),
 ('        g->swapchain_gen++;\n    } else {','        g->swapchain_gen++;\n        la_mark("swapchain made", 0);\n    } else {'),
 ('    if (!check_device_ok(g) || !configure_targets(g)) return 0uLL;\n    bool use_offscreen','    la_mark("render", quad_count);\n    if (!check_device_ok(g) || !configure_targets(g)) return 0uLL;\n    la_mark("render: targets ok", 0);\n    bool use_offscreen'),
 ('    ui_text_begin_frame(g->text);\n\n    // 1. Partition','    la_mark("render: latency ok", 0);\n    ui_text_begin_frame(g->text);\n\n    // 1. Partition'),
 ('    uint32_t ri = g->ring_ix;\n','    la_mark("render: text shaped", gn);\n    uint32_t ri = g->ring_ix;\n'),
 ('        HRESULT phr = IDXGISwapChain3_Present(g->swapchain, 1u, 0u);','        la_mark("present", 0);\n        HRESULT phr = IDXGISwapChain3_Present(g->swapchain, 1u, 0u);\n        la_mark("present end", (uint64_t)(uint32_t)phr);'),
],'.gpu','#include <string.h>\n')
sub(root+'/pkg/ui/win/shell_win.c',[
 ('    BORROW_SHELL(s, host);\n    if (!s || s->headless || !s->hwnd) return 0uLL;\n    bool want_hidden','    BORROW_SHELL(s, host);\n    if (!s || s->headless || !s->hwnd) return 0uLL;\n    la_mark("set visible", visible);\n    bool want_hidden'),
 ('        UpdateWindow(s->hwnd);\n    }\n    return 1uLL;','        la_mark("shown", 0);\n        UpdateWindow(s->hwnd);\n    }\n    la_mark("set visible end", 0);\n    return 1uLL;'),
 ('    if (tl_win_in_live_cb) return 0uLL;\n    return poll_internal(host, wait_ms, ev_buf, ev_cap);','    if (tl_win_in_live_cb) return 0uLL;\n    la_mark("poll", wait_ms);\n    uint64_t got = poll_internal(host, wait_ms, ev_buf, ev_cap);\n    la_mark("poll end", got);\n    return got;'),
 ('    uint64_t n = poll_internal(host, wait_ms, ev_buf, ev_cap);\n    tl_win_live_fn = prev_fn;','    la_mark("poll", wait_ms);\n    uint64_t n = poll_internal(host, wait_ms, ev_buf, ev_cap);\n    la_mark("poll end", n);\n    tl_win_live_fn = prev_fn;'),
 ('    if (!s || !s->gpu) return 0uLL;\n    bool offscreen_only','    if (!s || !s->gpu) return 0uLL;\n    la_mark("frame", quad_count);\n    bool offscreen_only'),
 ('    // Try DirectComposition first','    la_mark("make window", 0);\n    // Try DirectComposition first'),
 ('        case WM_SIZE: {','        case WM_SIZE: {\n            la_mark("size", (uint64_t)lp);'),
 ('        case WM_DPICHANGED: {','        case WM_DPICHANGED: {\n            la_mark("dpi", (uint64_t)wp);'),
 ('    tl_win_creating_hwnd = prev_creating_hwnd;\n    if (!pub_s) {','    tl_win_creating_hwnd = prev_creating_hwnd;\n    la_mark("window made", 0);\n    if (!pub_s) {'),
],'.win','#include "ui_win.h"\n')
