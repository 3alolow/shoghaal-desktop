// Hide the characters while a full-screen app is in front on the overlay's screen — a video, a presentation, a game
// (Windows). On macOS full-screen apps live in their own Space and the overlay already stays out
// (setVisibleOnAllWorkspaces … visibleOnFullScreen: false).
//
// Windows has no event for this, so every 1.5 s we look at the foreground window: if it is not ours, not the desktop
// or taskbar, sits on the overlay's monitor and covers that whole monitor, it is full screen.
// Uses koffi (prebuilt N-API FFI, no compiling) to call user32. If anything fails, the watch just stays off.
const IGNORE = new Set(['Progman', 'WorkerW', 'Shell_TrayWnd', 'Shell_SecondaryTrayWnd']);

function startFullscreenWatch({ getOverlay, getMain, onChange }) {
  if (process.platform !== 'win32') return () => {};
  let k;
  try { k = require('koffi'); } catch { return () => {}; }
  let api;
  try {
    const user32 = k.load('user32.dll');
    const RECT = k.struct('SHG_RECT', { left: 'int32', top: 'int32', right: 'int32', bottom: 'int32' });
    const MI = k.struct('SHG_MONITORINFO', { cbSize: 'uint32', rcMonitor: RECT, rcWork: RECT, dwFlags: 'uint32' });
    api = {
      MI,
      fg: user32.func('void* __stdcall GetForegroundWindow()'),
      rect: user32.func('bool __stdcall GetWindowRect(void* hWnd, _Out_ SHG_RECT* r)'),
      mon: user32.func('void* __stdcall MonitorFromWindow(void* hWnd, uint32 flags)'),
      info: user32.func('bool __stdcall GetMonitorInfoW(void* hMon, _Inout_ SHG_MONITORINFO* mi)'),
      cls: user32.func('int __stdcall GetClassNameW(void* hWnd, void* buf, int max)'),
    };
  } catch { return () => {}; }

  const hwndOf = (win) => {
    try { const b = win?.getNativeWindowHandle(); return b ? (b.length >= 8 ? b.readBigUInt64LE(0) : BigInt(b.readUInt32LE(0))) : null; } catch { return null; }
  };
  let full = false;

  const check = () => {
    try {
      const overlay = getOverlay();
      if (!overlay) return;
      const fg = api.fg();
      if (!fg) return;
      const addr = k.address(fg);
      if (addr === hwndOf(overlay) || addr === hwndOf(getMain())) return;      // our own window: keep things as they are
      const buf = Buffer.alloc(256 * 2);
      const n = api.cls(fg, buf, 256);
      const cls = n > 0 ? buf.toString('utf16le', 0, n * 2) : '';
      let now = false;
      if (!IGNORE.has(cls)) {
        const r = {};
        api.rect(fg, r);
        const ovHwnd = overlay.getNativeWindowHandle();
        const ovMon = api.mon(ovHwnd, 2);            // MONITOR_DEFAULTTONEAREST
        const fgMon = api.mon(fg, 2);
        if (k.address(ovMon) === k.address(fgMon)) {
          const mi = { cbSize: k.sizeof(api.MI) };
          api.info(fgMon, mi);
          const m = mi.rcMonitor;
          now = r.left <= m.left && r.top <= m.top && r.right >= m.right && r.bottom >= m.bottom;
        }
      }
      if (now !== full) { full = now; onChange(full); }
    } catch { /* a closed window between calls etc. — try again next tick */ }
  };
  const t = setInterval(check, 1500);
  return () => clearInterval(t);
}

module.exports = { startFullscreenWatch };
