const fs = require('fs');
const path = require('path');
const { execFile, spawn } = require('child_process');
const store = require('./store');

// Windows 掌机系统面板能力：
// - 显示：与 Windows「设置 → 系统 → 屏幕」同一通道的 WMI 背光
//         （root\wmi WmiMonitorBrightness 读取 / WmiMonitorBrightnessMethods.WmiSetBrightness 写入），
//         依次回退 DDC/CI（dxva2.dll）与 Gamma 软件调暗（退出前端时恢复）
// - 音频：Core Audio COM（IMMDeviceEnumerator / IAudioEndpointVolume / IPropertyStore）
//         枚举输出设备、读写音量、切换默认输出设备
// - 网络：按 Win11「设置 → 网络和 Internet」同源链路，netsh wlan 读取/扫描/连接/断开/
//         忘记 Wi-Fi 配置，WinRT Radio.SetStateAsync 无弹窗切换 Wi-Fi 开关（必要时回退提权）
// - 存储：WMI Win32_LogicalDisk + 物理磁盘 MediaType/InterfaceType 分类
// 所有脚本写入 userData/scripts（UTF-8 BOM，兼容 PowerShell 5.1），结果统一以 JSON 返回。

function scriptsDir() {
  const dir = path.join(store.dataDir(), 'scripts');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const PS_BODY = '$ErrorActionPreference = "Stop"\n[Console]::OutputEncoding = [System.Text.Encoding]::UTF8\n';

const DISPLAY_PS1 = `param([string]$Action = "get", [int]$Value = -1)
${PS_BODY}$res = [ordered]@{ ok = $false; supported = $false; brightness = 80; min = 0; max = 100; method = "none"; error = "" }
function Out-Result { $res.error = ""; $res | ConvertTo-Json -Compress; exit 0 }

# 1) WMI 背光：与 Windows「设置 → 系统 → 屏幕」亮度滑块完全同一通道（Monitor.sys）
try {
  $cur = @(Get-CimInstance -Namespace root\\wmi -ClassName WmiMonitorBrightness -ErrorAction Stop | Where-Object { $_.Active -ne $false })
  $methods = @(Get-CimInstance -Namespace root\\wmi -ClassName WmiMonitorBrightnessMethods -ErrorAction Stop | Where-Object { $_.Active -ne $false })
  if ($cur.Count -gt 0 -and $methods.Count -gt 0) {
    $res.supported = $true
    $res.method = "wmi"
    $res.brightness = [int]$cur[0].CurrentBrightness
    # 注意：Levels 是档位数量，Level 才是各档位亮度数组
    $lv = @($cur[0].Level)
    if ($lv.Count -gt 0) {
      $res.min = [int]($lv | Measure-Object -Minimum).Minimum
      $res.max = [int]($lv | Measure-Object -Maximum).Maximum
    }
    if ($Action -eq "set") {
      if ($Value -lt $res.min -or $Value -gt $res.max) { throw ("亮度需在 " + $res.min + "–" + $res.max + " 之间") }
      foreach ($m in $methods) {
        # Get-CimInstance 返回的是 CimInstance，必须经 Invoke-CimMethod 调用 WMI 方法
        $call = Invoke-CimMethod -InputObject $m -MethodName WmiSetBrightness -Arguments @{ Timeout = [uint32]1; Brightness = [byte]$Value } -ErrorAction Stop
        if ($null -ne $call.ReturnValue -and [int]$call.ReturnValue -ne 0) { throw ("WmiSetBrightness 返回 " + $call.ReturnValue) }
      }
      $res.brightness = $Value
      # 读回实际亮度：自适应亮度/电源策略可能覆盖设定值
      try {
        $after = @(Get-CimInstance -Namespace root\\wmi -ClassName WmiMonitorBrightness -ErrorAction Stop | Where-Object { $_.Active -ne $false })
        if ($after.Count -gt 0) { $res.brightness = [int]$after[0].CurrentBrightness }
      } catch {}
    }
    $res.ok = $true
    Out-Result
  }
} catch { $res.error = $_.Exception.Message }

# 2) DDC/CI（dxva2.dll，外接屏）与 3) Gamma 软件调暗（无硬件背光时兜底）
$displayCs = @'
using System;
using System.Runtime.InteropServices;

public static class NebulaDisplay {
  [DllImport("user32.dll")] static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr clip, EnumProc cb, IntPtr data);
  delegate bool EnumProc(IntPtr hMonitor, IntPtr hdc, IntPtr rect, IntPtr data);
  [DllImport("dxva2.dll")] static extern bool GetNumberOfPhysicalMonitorsFromHMONITOR(IntPtr hMonitor, out uint count);
  [DllImport("dxva2.dll")] static extern bool GetPhysicalMonitorsFromHMONITOR(IntPtr hMonitor, uint count, [Out] PHYSICAL_MONITOR[] monitors);
  [DllImport("dxva2.dll")] static extern bool GetMonitorBrightness(IntPtr hMonitor, out uint min, out uint cur, out uint max);
  [DllImport("dxva2.dll")] static extern bool SetMonitorBrightness(IntPtr hMonitor, uint brightness);
  [DllImport("user32.dll")] static extern IntPtr GetDC(IntPtr hWnd);
  [DllImport("user32.dll")] static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);
  [DllImport("gdi32.dll")] static extern bool SetDeviceGammaRamp(IntPtr hDC, IntPtr lpRamp);
  [DllImport("gdi32.dll")] static extern bool GetDeviceGammaRamp(IntPtr hDC, IntPtr lpRamp);

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct PHYSICAL_MONITOR {
    public IntPtr hPhysicalMonitor;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string Description;
  }

  static short[] BuildRamp(double pct) {
    var ramp = new short[768];
    double f = Math.Max(0.05, Math.Min(1.0, pct));
    for (int c = 0; c < 3; c++)
      for (int i = 0; i < 256; i++)
        ramp[c * 256 + i] = unchecked((short)(ushort)Math.Min(65535, Math.Round(i * 257 * f)));
    return ramp;
  }

  static IntPtr ToPtr(short[] ramp) {
    IntPtr buf = Marshal.AllocHGlobal(ramp.Length * sizeof(short));
    Marshal.Copy(ramp, 0, buf, ramp.Length);
    return buf;
  }

  public static bool SetGamma(double pct) {
    IntPtr dc = GetDC(IntPtr.Zero);
    if (dc == IntPtr.Zero) return false;
    IntPtr buf = ToPtr(BuildRamp(pct));
    bool ok = SetDeviceGammaRamp(dc, buf);
    Marshal.FreeHGlobal(buf);
    ReleaseDC(IntPtr.Zero, dc);
    return ok;
  }

  public static double GetGammaBrightness() {
    IntPtr dc = GetDC(IntPtr.Zero);
    if (dc == IntPtr.Zero) return 100;
    IntPtr buf = Marshal.AllocHGlobal(768 * sizeof(short));
    bool ok = GetDeviceGammaRamp(dc, buf);
    short[] ramp = new short[768];
    if (ok) Marshal.Copy(buf, ramp, 0, 768);
    Marshal.FreeHGlobal(buf);
    ReleaseDC(IntPtr.Zero, dc);
    if (!ok) return 100;
    const int refIdx = 128;
    double v = unchecked((ushort)ramp[refIdx]);
    return Math.Max(5, Math.Min(100, Math.Round(v / (refIdx * 257.0) * 100)));
  }

  public static string Ddc(int action, int value) {
    var handles = new System.Collections.Generic.List<IntPtr>();
    EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, delegate(IntPtr hMonitor, IntPtr hdc, IntPtr rect, IntPtr data) {
      uint count;
      if (!GetNumberOfPhysicalMonitorsFromHMONITOR(hMonitor, out count) || count == 0) return true;
      var monitors = new PHYSICAL_MONITOR[count];
      if (!GetPhysicalMonitorsFromHMONITOR(hMonitor, count, monitors)) return true;
      for (int i = 0; i < monitors.Length; i++) handles.Add(monitors[i].hPhysicalMonitor);
      return true;
    }, IntPtr.Zero);
    int min = 0, max = 100, cur = 80;
    foreach (var h in handles) {
      uint mn, cr, mx;
      if (GetMonitorBrightness(h, out mn, out cr, out mx)) { min = (int)mn; max = (int)mx; cur = (int)cr; break; }
    }
    if (max > min) {
      if (action == 1) {
        int v = Math.Max(min, Math.Min(max, value));
        bool ok = false;
        foreach (var h in handles) {
          uint mn, cr, mx;
          if (GetMonitorBrightness(h, out mn, out cr, out mx) && SetMonitorBrightness(h, (uint)v)) ok = true;
        }
        if (!ok) return "{}";
        cur = v;
      }
      return "{\\"method\\":\\"ddc\\",\\"min\\":" + min + ",\\"max\\":" + max + ",\\"brightness\\":" + cur + "}";
    }
    return "{}";
  }
}
'@
try {
  Add-Type -TypeDefinition $displayCs -ErrorAction Stop
  $json = [NebulaDisplay]::Ddc($(if ($Action -eq "set") { 1 } else { 0 }), $Value)
  if ($json -and $json.Contains('"method"')) {
    $d = $json | ConvertFrom-Json
    $res.supported = $true
    $res.method = $d.method
    $res.min = [int]$d.min
    $res.max = [int]$d.max
    $res.brightness = [int]$d.brightness
    $res.ok = $true
    Out-Result
  }
  # 无硬件背光：Gamma 软件调暗兜底，通过 GetDeviceGammaRamp 读回当前档位
  $gammaPct = [int][NebulaDisplay]::GetGammaBrightness()
  if ($Action -eq "restore") {
    [void][NebulaDisplay]::SetGamma(1.0)
    $gammaPct = 100
  } elseif ($Action -eq "set") {
    $v = [Math]::Max(5, [Math]::Min(100, $Value))
    if (-not [NebulaDisplay]::SetGamma($v / 100.0)) {
      $res.error = "SetDeviceGammaRamp 失败"
      $res | ConvertTo-Json -Compress
      exit 0
    }
    $gammaPct = $v
  }
  $res.supported = $true
  $res.method = "gamma"
  $res.min = 5
  $res.max = 100
  $res.brightness = $gammaPct
  $res.ok = $true
  Out-Result
} catch { $res.error = $_.Exception.Message }
$res | ConvertTo-Json -Compress
`;

const AUDIO_CS = `
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

// 与 Windows 11「设置 → 系统 → 声音」相同的 Core Audio 链路：
// 枚举/默认设备 = IMMDeviceEnumerator；音量与静音 = IAudioEndpointVolume；
// 切换默认输出 = IPolicyConfig::SetDefaultEndpoint（声音控制面板同源接口）。
public static class NebulaAudio {
  [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
  public class MMDeviceEnumeratorClass { }

  [ComImport, Guid("870AF99C-171D-4F9E-AF0D-E63DF40C2BC9")]
  public class PolicyConfigClientClass { }

  [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IMMDeviceEnumerator {
    [PreserveSig] int EnumAudioEndpoints(int dataFlow, int dwStateMask, out IntPtr ppDevices);
    [PreserveSig] int GetDefaultAudioEndpoint(int dataFlow, int role, out IntPtr ppEndpoint);
    [PreserveSig] int GetDevice(string pwstrId, out IntPtr ppDevice);
    [PreserveSig] int RegisterEndpointNotificationCallback(IntPtr pClient);
    [PreserveSig] int UnregisterEndpointNotificationCallback(IntPtr pClient);
  }
  [ComImport, Guid("F8679F50-850A-41CF-9C72-430F290290C8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IPolicyConfig {
    [PreserveSig] int GetMixFormat(IntPtr a, IntPtr b);
    [PreserveSig] int GetDeviceFormat(IntPtr a, int b, IntPtr c);
    [PreserveSig] int ResetDeviceFormat(IntPtr a);
    [PreserveSig] int SetDeviceFormat(IntPtr a, IntPtr b, IntPtr c);
    [PreserveSig] int GetProcessingPeriod(IntPtr a, int b, IntPtr c, IntPtr d);
    [PreserveSig] int SetProcessingPeriod(IntPtr a, IntPtr b);
    [PreserveSig] int GetShareMode(IntPtr a, IntPtr b);
    [PreserveSig] int SetShareMode(IntPtr a, IntPtr b);
    [PreserveSig] int GetPropertyValue(IntPtr a, IntPtr b, IntPtr c);
    [PreserveSig] int SetPropertyValue(IntPtr a, IntPtr b, IntPtr c);
    [PreserveSig] int SetDefaultEndpoint([MarshalAs(UnmanagedType.LPWStr)] string wszDeviceId, int eRole);
    [PreserveSig] int SetEndpointVisibility([MarshalAs(UnmanagedType.LPWStr)] string wszDeviceId, int state);
  }
  [ComImport, Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IMMDeviceCollection {
    [PreserveSig] int GetCount(out int pcDevices);
    [PreserveSig] int Item(int nDevice, out IntPtr ppDevice);
  }
  [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IMMDevice {
    [PreserveSig] int Activate(ref Guid iid, int dwClsCtx, IntPtr pActivationParams, [MarshalAs(UnmanagedType.IUnknown)] out object ppInterface);
    [PreserveSig] int OpenPropertyStore(int stgm, out IntPtr ppstm);
    [PreserveSig] int GetId([MarshalAs(UnmanagedType.LPWStr)] out string ppstrId);
    [PreserveSig] int GetState(out int pdwState);
  }
  [ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IPropertyStore {
    [PreserveSig] int GetCount(out int cProps);
    [PreserveSig] int GetAt(int iProp, ref PROPERTYKEY pkey);
    [PreserveSig] int GetValue(ref PROPERTYKEY key, out PROPVARIANT pv);
    [PreserveSig] int SetValue(ref PROPERTYKEY key, ref PROPVARIANT pv);
    [PreserveSig] int Commit();
  }
  [ComImport, Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IAudioEndpointVolume {
    [PreserveSig] int RegisterControlChangeNotify(IntPtr pNotify);
    [PreserveSig] int UnregisterControlChangeNotify(IntPtr pNotify);
    [PreserveSig] int GetChannelCount(out int pnChannelCount);
    [PreserveSig] int SetMasterVolumeLevel(float fLevelDB, ref Guid pguidEventContext);
    [PreserveSig] int SetMasterVolumeLevelScalar(float fLevel, ref Guid pguidEventContext);
    [PreserveSig] int GetMasterVolumeLevel(out float pfLevelDB);
    [PreserveSig] int GetMasterVolumeLevelScalar(out float pfLevel);
    [PreserveSig] int SetChannelVolumeLevel(int nChannel, float fLevelDB, ref Guid pguidEventContext);
    [PreserveSig] int SetChannelVolumeLevelScalar(int nChannel, float fLevel, ref Guid pguidEventContext);
    [PreserveSig] int GetChannelVolumeLevel(int nChannel, out float pfLevelDB);
    [PreserveSig] int GetChannelVolumeLevelScalar(int nChannel, out float pfLevel);
    [PreserveSig] int SetMute([MarshalAs(UnmanagedType.Bool)] bool bMute, ref Guid pguidEventContext);
    [PreserveSig] int GetMute([MarshalAs(UnmanagedType.Bool)] out bool pbMute);
    [PreserveSig] int GetVolumeStepInfo(out int pnStep, out int pnStepCount);
    [PreserveSig] int VolumeStepUp(ref Guid pguidEventContext);
    [PreserveSig] int VolumeStepDown(ref Guid pguidEventContext);
    [PreserveSig] int QueryHardwareSupport(out int pdwHardwareSupportMask);
    [PreserveSig] int GetVolumeRange(out float pflVolumeMindB, out float pflVolumeMaxdB, out float pflVolumeIncrementdB);
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct PROPERTYKEY { public Guid fmtid; public uint pid; }
  [StructLayout(LayoutKind.Explicit, Size = 24)]
  public struct PROPVARIANT {
    [FieldOffset(0)] public ushort vt;
    [FieldOffset(8)] public IntPtr pwszVal;
  }

  private static IMMDevice AsDevice(IntPtr p) {
    if (p == IntPtr.Zero) return null;
    try { return (IMMDevice)Marshal.GetObjectForIUnknown(p); } catch { return null; }
  }
  private static IMMDeviceCollection AsCollection(IntPtr p) {
    if (p == IntPtr.Zero) return null;
    try { return (IMMDeviceCollection)Marshal.GetObjectForIUnknown(p); } catch { return null; }
  }
  private static IMMDevice ResolveDefaultFlow(IMMDeviceEnumerator en, int dataFlow, int[] roles) {
    for (int i = 0; i < roles.Length; i++) {
      IntPtr p = IntPtr.Zero;
      if (en.GetDefaultAudioEndpoint(dataFlow, roles[i], out p) == 0) {
        IMMDevice d = AsDevice(p);
        if (d != null) return d;
      }
    }
    IntPtr pCol = IntPtr.Zero;
    IMMDeviceCollection col = null;
    if (en.EnumAudioEndpoints(dataFlow, 1, out pCol) == 0) col = AsCollection(pCol);
    if (col != null) {
      int count;
      col.GetCount(out count);
      for (int i = 0; i < count; i++) {
        IntPtr pDev = IntPtr.Zero;
        if (col.Item(i, out pDev) != 0) continue;
        IMMDevice d = AsDevice(pDev);
        if (d == null) continue;
        int st;
        d.GetState(out st);
        if (st == 1) return d;
      }
    }
    return null;
  }
  public static IMMDevice ResolveDefault(IMMDeviceEnumerator en) {
    return ResolveDefaultFlow(en, 0, new int[] { 1, 0, 2 }); // eMultimedia, eConsole, eCommunications
  }
  private static IMMDevice ResolveDefaultCapture(IMMDeviceEnumerator en) {
    return ResolveDefaultFlow(en, 1, new int[] { 2, 1, 0 }); // 采集设备优先 eCommunications
  }
  public static int GetCaptureVolume() {
    IMMDeviceEnumerator en = (IMMDeviceEnumerator)(new MMDeviceEnumeratorClass());
    IMMDevice dev = ResolveDefaultCapture(en);
    if (dev == null) return -1;
    float v = GetVolume(dev);
    return v >= 0 ? (int)Math.Round(v * 100) : -1;
  }
  public static int SetCaptureVolume(int volume) {
    IMMDeviceEnumerator en = (IMMDeviceEnumerator)(new MMDeviceEnumeratorClass());
    IMMDevice dev = ResolveDefaultCapture(en);
    if (dev == null) return -1;
    return SetVolume(dev, volume / 100f);
  }
  public static object[] ListDevices(out string defaultId, out int defaultVolume, out bool defaultMute, out string trace) {
    IMMDeviceEnumerator en = (IMMDeviceEnumerator)(new MMDeviceEnumeratorClass());
    defaultId = "";
    defaultVolume = 0;
    defaultMute = false;
    trace = "";
    IMMDevice def = ResolveDefault(en);
    if (def != null) {
      string did;
      def.GetId(out did);
      defaultId = did;
      float dv = GetVolume(def);
      defaultVolume = dv >= 0 ? (int)Math.Round(dv * 100) : 0;
      defaultMute = IsMuted(def);
    }
    var list = new List<object>();
    IMMDevice firstActive = null;
    IntPtr pCol = IntPtr.Zero;
    int hrEnum = en.EnumAudioEndpoints(0, 1, out pCol);
    trace += " enum=" + hrEnum.ToString("X8");
    IMMDeviceCollection col = AsCollection(pCol);
    if (col != null) {
      int count;
      col.GetCount(out count);
      for (int i = 0; i < count; i++) {
        IntPtr pDev = IntPtr.Zero;
        if (col.Item(i, out pDev) != 0) continue;
        IMMDevice d = AsDevice(pDev);
        if (d == null) continue;
        string id;
        d.GetId(out id);
        int st;
        d.GetState(out st);
        float v = GetVolume(d);
        if (firstActive == null && st == 1) firstActive = d;
        list.Add(new Dictionary<string, object> {
          { "id", id }, { "name", GetName(d) }, { "state", st },
          { "isDefault", id == defaultId },
          { "volume", v >= 0 ? (int)Math.Round(v * 100) : 0 },
          { "mute", IsMuted(d) }
        });
      }
    }
    if (string.IsNullOrEmpty(defaultId) && firstActive != null) {
      string fid;
      firstActive.GetId(out fid);
      defaultId = fid;
      float fv = GetVolume(firstActive);
      defaultVolume = fv >= 0 ? (int)Math.Round(fv * 100) : 0;
      defaultMute = IsMuted(firstActive);
      foreach (var item in list) {
        var dict = item as Dictionary<string, object>;
        if (dict != null && (string)dict["id"] == fid) dict["isDefault"] = true;
      }
    }
    return list.ToArray();
  }
  public static int Apply(string deviceId, int volume, int mute) {
    IMMDeviceEnumerator en = (IMMDeviceEnumerator)(new MMDeviceEnumeratorClass());
    IMMDevice def = null;
    if (!string.IsNullOrEmpty(deviceId)) {
      IntPtr pTarget = IntPtr.Zero;
      int hr = en.GetDevice(deviceId, out pTarget);
      if (hr != 0) return hr;
      def = AsDevice(pTarget);
      if (def == null) return -1;
      // CLSID CPolicyConfigClient / IID IPolicyConfig，与 mmsys.cpl 同源
      IPolicyConfig policy = (IPolicyConfig)Activator.CreateInstance(
        Type.GetTypeFromCLSID(new Guid("870AF99C-171D-4F9E-AF0D-E63DF40C2BC9")));
      int firstErr = 0;
      int okRoles = 0;
      for (int role = 0; role <= 2; role++) {
        int r = policy.SetDefaultEndpoint(deviceId, role);
        if (r >= 0) okRoles++;
        else if (firstErr == 0) firstErr = r;
      }
      // 部分虚拟设备仅支持部分角色，只要有一个角色设置成功即视为切换成功
      if (okRoles == 0) return firstErr;
    } else {
      def = ResolveDefault(en);
      if (def == null) return -1;
    }
    if (volume >= 0) {
      int hr = SetVolume(def, volume / 100f);
      if (hr < 0) return hr;
    }
    if (mute >= 0) {
      int hr = SetMute(def, mute == 1);
      if (hr < 0) return hr;
    }
    return 0;
  }
  private static string GetName(IMMDevice dev) {
    IntPtr pStore = IntPtr.Zero;
    try {
      if (dev.OpenPropertyStore(0, out pStore) != 0) return "";
      IPropertyStore ps = (IPropertyStore)Marshal.GetObjectForIUnknown(pStore);
      try {
        PROPERTYKEY key = new PROPERTYKEY();
        key.fmtid = new Guid("A45C254E-DF1C-4EFD-8020-67D146A850E0");
        key.pid = 14; // PKEY_Device_FriendlyName
        PROPVARIANT pv;
        if (ps.GetValue(ref key, out pv) == 0 && pv.vt == 31 && pv.pwszVal != IntPtr.Zero)
          return Marshal.PtrToStringUni(pv.pwszVal) ?? "";
        return "";
      } finally { Marshal.ReleaseComObject(ps); }
    } catch { return ""; }
  }
  public static float GetVolume(IMMDevice dev) {
    Guid iid = typeof(IAudioEndpointVolume).GUID;
    object o;
    if (dev.Activate(ref iid, 23, IntPtr.Zero, out o) != 0) return -1;
    try {
      float v;
      return ((IAudioEndpointVolume)o).GetMasterVolumeLevelScalar(out v) == 0 ? v : -1;
    } catch { return -1; }
    finally { Marshal.ReleaseComObject(o); }
  }
  public static int SetVolume(IMMDevice dev, float scalar) {
    Guid iid = typeof(IAudioEndpointVolume).GUID;
    Guid ctx = Guid.Empty;
    object o;
    if (dev.Activate(ref iid, 23, IntPtr.Zero, out o) != 0) return -1;
    try { return ((IAudioEndpointVolume)o).SetMasterVolumeLevelScalar(scalar, ref ctx); }
    catch { return -1; }
    finally { Marshal.ReleaseComObject(o); }
  }
  public static bool IsMuted(IMMDevice dev) {
    Guid iid = typeof(IAudioEndpointVolume).GUID;
    object o;
    if (dev.Activate(ref iid, 23, IntPtr.Zero, out o) != 0) return false;
    try {
      bool m;
      return ((IAudioEndpointVolume)o).GetMute(out m) == 0 && m;
    } catch { return false; }
    finally { Marshal.ReleaseComObject(o); }
  }
  public static int SetMute(IMMDevice dev, bool muted) {
    Guid iid = typeof(IAudioEndpointVolume).GUID;
    Guid ctx = Guid.Empty;
    object o;
    if (dev.Activate(ref iid, 23, IntPtr.Zero, out o) != 0) return -1;
    try { return ((IAudioEndpointVolume)o).SetMute(muted, ref ctx); }
    catch { return -1; }
    finally { Marshal.ReleaseComObject(o); }
  }
}
`;

const AUDIO_PS1 = `param([string]$Action = "get", [double]$Value = -1, [string]$DeviceId = "", [int]$Mute = -1, [int]$MicVolume = -1)
${PS_BODY}$res = [ordered]@{ ok = $false; devices = @(); defaultId = ""; volume = 0; muted = $false; micVolume = -1; micPresent = $false; error = "" }
try {
  $sig = @'
${AUDIO_CS}
'@
  if (-not ("NebulaAudio" -as [type])) { Add-Type -TypeDefinition $sig -Language CSharp }

  $devId = ""
  $vol = -1
  $muteFlag = -1
  if ($Action -eq "device" -and $DeviceId) { $devId = $DeviceId }
  if ($Action -eq "volume" -and $Value -ge 0 -and $Value -le 100) { $vol = [int][Math]::Round($Value) }
  if ($Mute -ge 0 -and $Mute -le 1) { $muteFlag = $Mute }
  if ($devId -or $vol -ge 0 -or $muteFlag -ge 0) {
    $hr = [NebulaAudio]::Apply($devId, $vol, $muteFlag)
    if ($hr -lt 0) { throw ("音频设置失败（HRESULT " + $hr + "）") }
    Start-Sleep -Milliseconds 200
  }
  if ($Action -eq "mic-volume" -and $MicVolume -ge 0 -and $MicVolume -le 100) {
    $hr = [NebulaAudio]::SetCaptureVolume($MicVolume)
    if ($hr -lt 0) { throw ("麦克风音量设置失败（HRESULT " + $hr + "）") }
  }
  try {
    $mv = [NebulaAudio]::GetCaptureVolume()
    $res.micVolume = if ($mv -ge 0) { $mv } else { -1 }
    $res.micPresent = ($mv -ge 0)
  } catch { $res.micVolume = -1; $res.micPresent = $false }

  $defId = ""
  $defVol = 0
  $defMute = $false
  $trace = ""
  $devices = [NebulaAudio]::ListDevices([ref]$defId, [ref]$defVol, [ref]$defMute, [ref]$trace)
  $res.defaultId = $defId
  $res.volume = $defVol
  $res.muted = $defMute
  $res.devices = @($devices)
  $res.trace = $trace
  $res.ok = $true
} catch {
  $res.error = $_.Exception.Message
}
$res | ConvertTo-Json -Compress -Depth 8
`;

// 常驻 Core Audio 通知：硬件音量键 / 系统混音器 / 其他程序调整音量时实时推送，
// 避免前端只能靠定时轮询才能发现音量变化。
const AUDIO_WATCH_CS = `
[ComImport, Guid("657804FA-D6AD-4496-8A60-352752AF4F89"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IAudioEndpointVolumeCallback { void OnNotify(IntPtr pNotifyData); }
[StructLayout(LayoutKind.Sequential)]
public struct AUDIO_VOLUME_NOTIFICATION_DATA {
  public Guid guidEventContext;
  public int bMuted;
  public float fMasterVolume;
  public int nChannels;
}
public class NebulaAudioNotify : IAudioEndpointVolumeCallback {
  public void OnNotify(IntPtr pNotifyData) {
    try {
      var d = (AUDIO_VOLUME_NOTIFICATION_DATA)Marshal.PtrToStructure(pNotifyData, typeof(AUDIO_VOLUME_NOTIFICATION_DATA));
      Console.WriteLine("AUDIO_CHANGE:" + Math.Round(d.fMasterVolume * 100) + ":" + (d.bMuted != 0 ? "1" : "0"));
      Console.Out.Flush();
    } catch { /* ignore */ }
  }
}
[ComImport, Guid("7991ECE9-6E22-483F-DF09-7B485246166C"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IMMNotificationClient {
  void OnDeviceStateChanged([MarshalAs(UnmanagedType.LPWStr)] string pwstrDeviceId, int dwNewState);
  void OnDefaultDeviceChanged(int dataFlow, int role, [MarshalAs(UnmanagedType.LPWStr)] string pwstrDefaultDeviceId);
  void OnDeviceAdded([MarshalAs(UnmanagedType.LPWStr)] string pwstrDeviceId);
  void OnDeviceRemoved([MarshalAs(UnmanagedType.LPWStr)] string pwstrDeviceId);
  void OnPropertyValueChanged([MarshalAs(UnmanagedType.LPWStr)] string pwstrDeviceId, NebulaAudio.PROPERTYKEY key);
}
public class NebulaDeviceNotify : IMMNotificationClient {
  public void OnDeviceStateChanged(string id, int state) { }
  public void OnDefaultDeviceChanged(int flow, int role, string id) {
    if (flow == 0 && role == 1) {
      Console.WriteLine("AUDIO_DEFAULT_CHANGED");
      Console.Out.Flush();
    }
  }
  public void OnDeviceAdded(string id) { }
  public void OnDeviceRemoved(string id) { }
  public void OnPropertyValueChanged(string id, NebulaAudio.PROPERTYKEY key) { }
}
public static class NebulaAudioWatch {
  private static NebulaAudioNotify cb;
  private static IntPtr cbPtr;
  private static NebulaDeviceNotify dcb;
  private static IntPtr dcbPtr;
  private static NebulaAudio.IAudioEndpointVolume vol;
  public static int Start() {
    try {
      var en = (NebulaAudio.IMMDeviceEnumerator)Activator.CreateInstance(Type.GetTypeFromCLSID(new Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")));
      var dev = NebulaAudio.ResolveDefault(en);
      if (dev == null) return -1;
      Guid iid = typeof(NebulaAudio.IAudioEndpointVolume).GUID;
      object o;
      if (dev.Activate(ref iid, 23, IntPtr.Zero, out o) != 0) return -2;
      vol = (NebulaAudio.IAudioEndpointVolume)o;
      cb = new NebulaAudioNotify();
      cbPtr = Marshal.GetComInterfaceForObject(cb, typeof(IAudioEndpointVolumeCallback));
      int hr = vol.RegisterControlChangeNotify(cbPtr);
      if (hr < 0) return hr;
      dcb = new NebulaDeviceNotify();
      dcbPtr = Marshal.GetComInterfaceForObject(dcb, typeof(IMMNotificationClient));
      en.RegisterEndpointNotificationCallback(dcbPtr);
      Console.WriteLine("AUDIO_WATCH_READY");
      Console.Out.Flush();
      while (true) System.Threading.Thread.Sleep(500);
    } catch (Exception e) {
      Console.WriteLine("AUDIO_WATCH_ERR:" + e.Message);
      Console.Out.Flush();
      return -99;
    }
  }
}
`;

const AUDIO_WATCH_PS1 = `param()
${PS_BODY}$sig = @'
${AUDIO_CS}${AUDIO_WATCH_CS}
'@
if (-not ("NebulaAudioWatch" -as [type])) { Add-Type -TypeDefinition $sig -Language CSharp }
[NebulaAudioWatch]::Start() | Out-Null
`;

const NETWORK_PS1 = `param([string]$Action = "info", [string]$Ssid = "", [string]$Password = "", [int]$Enable = -1)
${PS_BODY}$wifiObj = [ordered]@{ present = $false; enabled = $false; connected = $false; ssid = ""; status = ""; signal = 0; bssid = ""; band = ""; channel = "";
  auth = ""; ip = ""; ipv6 = ""; gateway = ""; dns = @(); mac = ""; adapter = ""; speed = "" }
$ethObj = [ordered]@{ present = $false; enabled = $false; connected = $false; status = ""; ip = ""; ipv6 = ""; gateway = ""; dns = @(); mac = ""; adapter = ""; speed = "" }
$res = [ordered]@{ ok = $false; connected = $false; internet = $false; wifiEnabled = $false; ssid = ""; status = ""; signal = 0; bssid = ""; band = ""; channel = "";
  auth = ""; ip = ""; ipv6 = ""; gateway = ""; dns = @(); mac = ""; adapter = ""; networks = @(); wifi = $wifiObj; ethernet = $ethObj; error = "" }
function Norm-Mac($v) { return ([string]$v).Replace("-", "").Replace(":", "").ToUpperInvariant() }
function Get-Val($text, $keys) {
  foreach ($k in $keys) {
    $m = [regex]::Match($text, "(?im)^[ \\t]*" + $k + "[ \\t]*:[ \\t]*(.+?)[ \\t]*$")
    if ($m.Success) { return $m.Groups[1].Value.Trim() }
  }
  return ""
}
function Read-WlanInfo($obj, $text) {
  $state = Get-Val $text @("State", "状态")
  $ssid = Get-Val $text @("SSID", "网络名称")
  $obj.status = $state
  $obj.ssid = $ssid
  $obj.connected = ($state -match "^(connected|已连接)$")
  $sig = Get-Val $text @("Signal", "信号")
  $mn = [regex]::Match($sig, "(\\d+)")
  if ($mn.Success) { $obj.signal = [int]$mn.Groups[1].Value }
  $obj.bssid = Get-Val $text @("BSSID")
  $obj.band = Get-Val $text @("Band", "频段")
  $obj.channel = Get-Val $text @("Channel", "信道", "频道")
  $obj.auth = Get-Val $text @("Authentication", "身份验证")
  $obj.mac = Get-Val $text @("Physical address", "物理地址")
  $obj.adapter = Get-Val $text @("Description", "描述")
  if (-not $obj.adapter) { $obj.adapter = Get-Val $text @("Name", "名称") }
  try {
    $allCfg = @(Get-NetIPConfiguration -ErrorAction Stop)
    if ($obj.mac) {
      $wantMac = Norm-Mac $obj.mac
      $cfg = $allCfg | Where-Object { $_.NetAdapter -and (Norm-Mac $_.NetAdapter.MacAddress) -eq $wantMac } | Select-Object -First 1
      if ($cfg) {
        if ($cfg.IPv4Address -and ([string]$cfg.IPv4Address.IPAddress -notmatch "^169\\.254\\.")) { $obj.ip = [string]$cfg.IPv4Address.IPAddress }
        if ($cfg.IPv6Address) { $obj.ipv6 = [string]$cfg.IPv6Address.IPAddress }
        if ($cfg.IPv4DefaultGateway) { $obj.gateway = [string]$cfg.IPv4DefaultGateway.NextHop }
        if ($cfg.DNSServer) { $obj.dns = @($cfg.DNSServer.ServerAddresses | Where-Object { $_ -and $_ -match "\\." }) }
        if (-not $obj.adapter -and $cfg.InterfaceAlias) { $obj.adapter = [string]$cfg.InterfaceAlias }
      }
    }
  } catch {}
}
function Get-NetCfgOf($adapter) {
  if (-not $adapter) { return $null }
  $idx = [int]$adapter.ifIndex
  return @(Get-NetIPConfiguration -ErrorAction SilentlyContinue) |
    Where-Object { ([int]$_.InterfaceIndex -eq $idx) -or ($_.InterfaceAlias -eq $adapter.Name) } |
    Select-Object -First 1
}
function Fill-IpInfo($obj, $cfg, $adapter) {
  if ($cfg) {
    $v4 = @($cfg.IPv4Address) | Select-Object -First 1
    if ($v4 -and $v4.IPAddress -and ([string]$v4.IPAddress -notmatch "^169\\.254\\.")) { $obj.ip = [string]$v4.IPAddress }
    $v6 = @($cfg.IPv6Address) | Where-Object { $_.IPAddress -and ([string]$_.IPAddress -notmatch "^fe80") } | Select-Object -First 1
    if (-not $v6) { $v6 = @($cfg.IPv6Address) | Select-Object -First 1 }
    if ($v6) { $obj.ipv6 = [string]$v6.IPAddress }
    $gw = @($cfg.IPv4DefaultGateway) | Select-Object -First 1
    if ($gw) { $obj.gateway = [string]$gw.NextHop }
    if ($cfg.DNSServer) { $obj.dns = @($cfg.DNSServer.ServerAddresses | Where-Object { $_ -and $_ -match "\\." }) }
  }
  if ($adapter) {
    $obj.mac = [string]$adapter.MacAddress
    $obj.adapter = if ($adapter.InterfaceDescription) { [string]$adapter.InterfaceDescription } else { [string]$adapter.Name }
    $obj.status = [string]$adapter.Status
    if ($adapter.LinkSpeed) { $obj.speed = [string]$adapter.LinkSpeed }
  }
}
function Get-WlanAuth($name) {
  $raw = & netsh wlan show networks 2>&1 | Out-String
  $blocks = [regex]::Split($raw, "(?m)^[ \\t]*SSID[ \\t]+\\d+[ \\t]*:[ \\t]*")
  foreach ($b in $blocks[1..($blocks.Count - 1)]) {
    $lines = $b -split "\\r?\\n"
    $n = if ($lines.Count -gt 0) { $lines[0].Trim() } else { "" }
    if ($n -eq $name) { return (Get-Val $b @("Authentication", "身份验证")) }
  }
  return ""
}
$adapters = @(Get-NetAdapter -Physical -ErrorAction SilentlyContinue)
# InterfaceType 数字枚举：6 = Ethernet，71 = Wireless80211
$wifiAdapters = @($adapters | Where-Object {
  ([int]$_.InterfaceType -eq 71) -or ($_.InterfaceDescription -match "Wireless|Wi-Fi|WLAN|无线") -or ($_.Name -match "Wi-Fi|WLAN|无线")
})
try {
  if ($Action -eq "wifi-switch") {
    if ($Enable -lt 0 -or $Enable -gt 1) { throw "缺少 Wi-Fi 开关参数" }
    if ($wifiAdapters.Count -eq 0) { throw "未检测到无线网卡" }
    foreach ($a in $wifiAdapters) {
      if ($Enable -eq 1) { Enable-NetAdapter -Name $a.Name -Confirm:$false -ErrorAction Stop }
      else { Disable-NetAdapter -Name $a.Name -Confirm:$false -ErrorAction Stop }
    }
    Start-Sleep -Milliseconds 600
  }

  if ($Action -eq "disconnect") {
    $out = & netsh wlan disconnect 2>&1 | Out-String
    if ($out -match "failed|失败") { throw ("断开 Wi-Fi 失败：" + $out.Trim()) }
    Start-Sleep -Milliseconds 800
  }

  if ($Action -eq "forget") {
    if (-not $Ssid) { throw "请选择要忘记的网络" }
    $out = & netsh wlan delete profile ("name=" + $Ssid) 2>&1 | Out-String
    if ($out -match "failed|失败|not found|找不到") { throw ("删除网络配置失败：" + $out.Trim()) }
  }

  if ($Action -eq "connect") {
    if (-not $Ssid) { throw "请选择要连接的 Wi-Fi" }
    $profXml = Join-Path $env:TEMP ("nebula-wlan-" + [guid]::NewGuid().ToString("N") + ".xml")
    $safeSsid = $Ssid.Replace("&", "&amp;").Replace("<", "&lt;").Replace(">", "&gt;").Replace('"', "&quot;")
    $hex = [BitConverter]::ToString([Text.Encoding]::UTF8.GetBytes($Ssid)).Replace("-", "")
    $scanAuth = Get-WlanAuth $Ssid
    if ($Password) {
      $safePass = $Password.Replace("&", "&amp;").Replace("<", "&lt;").Replace(">", "&gt;").Replace('"', "&quot;")
      if ($scanAuth -match "WPA3") { $auth = "WPA3SAE"; $enc = "AES" }
      elseif ($scanAuth -match "WPA2") { $auth = "WPA2PSK"; $enc = "AES" }
      elseif ($scanAuth -match "WPA") { $auth = "WPAPSK"; $enc = "TKIP" }
      else { $auth = "WPA2PSK"; $enc = "AES" }
      $keyXml = "<sharedKey><keyType>passPhrase</keyType><protected>false</protected><keyMaterial>" + $safePass + "</keyMaterial></sharedKey>"
    } else {
      $auth = "open"; $enc = "none"
      $keyXml = ""
    }
    $xml = '<?xml version="1.0" encoding="UTF-8"?>' +
      '<WLANProfile xmlns="http://www.microsoft.com/networking/WLAN/profile/v1">' +
      '<name>' + $safeSsid + '</name>' +
      '<SSIDConfig><SSID><hex>' + $hex + '</hex><name>' + $safeSsid + '</name></SSID></SSIDConfig>' +
      '<connectionType>ESS</connectionType><connectionMode>manual</connectionMode>' +
      '<MSM><security><authEncryption><authentication>' + $auth + '</authentication><encryption>' + $enc + '</encryption><useOneX>false</useOneX></authEncryption>' +
      $keyXml + '</security></MSM></WLANProfile>'
    [IO.File]::WriteAllText($profXml, $xml, (New-Object System.Text.UTF8Encoding($false)))
    try {
      [void](& netsh wlan delete profile ("name=" + $Ssid) 2>&1 | Out-String)
      $addOut = & netsh wlan add profile ("filename=" + $profXml) 2>&1 | Out-String
      if ($addOut -match "failed|失败") { throw ("保存 Wi-Fi 配置失败：" + $addOut.Trim()) }
    } finally { Remove-Item -LiteralPath $profXml -Force -ErrorAction SilentlyContinue }
    $conOut = & netsh wlan connect ("name=" + $Ssid) 2>&1 | Out-String
    if ($conOut -match "failed|失败|not found|找不到") { throw ("连接失败：" + $conOut.Trim()) }
    Start-Sleep -Milliseconds 1500
  }

  if ($Action -eq "scan") {
    $raw = & netsh wlan show networks mode=bssid 2>&1 | Out-String
    # 只吃掉冒号后的水平空白，避免把隐藏 SSID 后的换行与下一行一起吞掉
    $blocks = [regex]::Split($raw, "(?m)^[ \\t]*SSID[ \\t]+\\d+[ \\t]*:[ \\t]*")
    $list = @()
    if ($blocks.Count -gt 1) {
      foreach ($b in $blocks[1..($blocks.Count - 1)]) {
        $lines = $b -split "\\r?\\n"
        $name = if ($lines.Count -gt 0) { $lines[0].Trim() } else { "" }
        if (-not $name -or $name -match "^Network type|^Network Type|^网络类型") { continue }
        $sig = 0
        foreach ($sm in [regex]::Matches($b, "(?im)^[ \\t]*(?:Signal|信号)[ \\t]*:[ \\t]*(\\d+)%")) {
          $v = [int]$sm.Groups[1].Value
          if ($v -gt $sig) { $sig = $v }
        }
        $auth2 = Get-Val $b @("Authentication", "身份验证")
        $band2 = Get-Val $b @("Band", "频段")
        $ch2 = Get-Val $b @("Channel", "信道", "频道")
        $list += [ordered]@{ ssid = $name; signal = $sig; auth = $auth2; band = $band2; channel = $ch2 }
      }
    }
    $res.networks = $list
  }

  $rawInfo = & netsh wlan show interfaces 2>&1 | Out-String
  Read-WlanInfo $res $rawInfo
  $wifiIdx = if ($wifiAdapters.Count -gt 0) { [int]$wifiAdapters[0].ifIndex } else { -1 }
  $wifiAd = if ($wifiAdapters.Count -gt 0) { $wifiAdapters[0] } else { $null }
  $ethAd = @($adapters | Where-Object {
    ([int]$_.InterfaceType -eq 6) -and ([int]$_.ifIndex -ne $wifiIdx)
  } | Sort-Object @{Expression={ if ($_.Status -eq "Up") { 0 } else { 1 } }} | Select-Object -First 1)
  $ethAd = if ($ethAd.Count -gt 0) { $ethAd[0] } else { $null }
  Fill-IpInfo $res.wifi (Get-NetCfgOf $wifiAd) $wifiAd
  Fill-IpInfo $res.ethernet (Get-NetCfgOf $ethAd) $ethAd
  $res.wifi.connected = $res.connected
  $res.wifi.ssid = $res.ssid
  $res.wifi.status = $res.status
  $res.wifi.signal = $res.signal
  $res.wifi.auth = $res.auth
  $res.wifi.band = $res.band
  $res.wifi.channel = $res.channel
  $res.wifi.bssid = $res.bssid
  if (-not $res.wifi.adapter) { $res.wifi.adapter = $res.adapter }
  if (-not $res.wifi.mac) { $res.wifi.mac = $res.mac }
  if (-not $res.wifi.ip) { $res.wifi.ip = $res.ip }
  if (-not $res.wifi.gateway) { $res.wifi.gateway = $res.gateway }
  if (-not $res.wifi.dns -or $res.wifi.dns.Count -eq 0) { $res.wifi.dns = @($res.dns) }
  $res.wifi.present = ($null -ne $wifiAd)
  $res.wifi.enabled = ($null -ne $wifiAd -and [string]$wifiAd.AdminStatus -eq "Up")
  $res.ethernet.present = ($null -ne $ethAd)
  $res.ethernet.enabled = ($null -ne $ethAd -and [string]$ethAd.AdminStatus -eq "Up")
  $res.ethernet.connected = ($null -ne $ethAd -and ($ethAd.Status -eq "Up" -or [bool]$res.ethernet.ip))
  $res.wifiEnabled = $res.wifi.enabled
  try {
    $profiles = @(Get-NetConnectionProfile -ErrorAction Stop)
    $res.internet = [bool]($profiles | Where-Object { $_.IPv4Connectivity -eq "Internet" -or $_.IPv6Connectivity -eq "Internet" } | Select-Object -First 1)
  } catch {}
  # 顶层字段保留兼容：Wi-Fi 未连接但有线已连接时，用有线信息兜底
  if ($res.ethernet.connected -and -not $res.connected) {
    if (-not $res.ip) { $res.ip = [string]$res.ethernet.ip }
    if (-not $res.ipv6) { $res.ipv6 = [string]$res.ethernet.ipv6 }
    if (-not $res.gateway) { $res.gateway = [string]$res.ethernet.gateway }
    if (-not $res.dns -or $res.dns.Count -eq 0) { $res.dns = @($res.ethernet.dns) }
    if (-not $res.mac) { $res.mac = [string]$res.ethernet.mac }
    if (-not $res.adapter) { $res.adapter = [string]$res.ethernet.adapter }
  }
  $res.ok = $true
} catch {
  $res.error = $_.Exception.Message
}
$json = $res | ConvertTo-Json -Compress -Depth 8
if ($Action -eq "wifi-switch" -and $PSScriptRoot) {
  $json | Set-Content -LiteralPath (Join-Path $PSScriptRoot "sp-network-elevate-result.json") -Encoding UTF8 -Force
}
$json
`;

const NETWORK_ELEVATE_PS1 = `param([int]$Enable = 1)
${PS_BODY}$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$ps1 = Join-Path $dir "sp-network.ps1"
$resultPath = Join-Path $dir "sp-network-elevate-result.json"
if (Test-Path $resultPath) { Remove-Item -LiteralPath $resultPath -Force -ErrorAction SilentlyContinue }
$argLine = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $ps1 + '" -Action wifi-switch -Enable ' + $Enable
try {
  Start-Process -FilePath "powershell.exe" -ArgumentList $argLine -Verb RunAs -WindowStyle Hidden -Wait | Out-Null
} catch {
  $obj = [ordered]@{ ok = $false; error = ("UAC 已取消或提权失败：" + $_.Exception.Message); networks = @() }
  $obj | ConvertTo-Json -Compress; exit 0
}
if (Test-Path $resultPath) { Get-Content -Raw -LiteralPath $resultPath -Encoding UTF8 }
else { '{"ok":false,"error":"Wi-Fi 开关执行失败"}' }
`;

const STORAGE_PS1 = `param()
${PS_BODY}$res = [ordered]@{ ok = $false; disks = @(); error = "" }
try {
  $disks = @(Get-CimInstance Win32_DiskDrive)
  $parts = @(Get-CimInstance Win32_DiskPartition)
  $lds = @(Get-CimInstance Win32_LogicalDisk)
  $a1 = @(Get-CimInstance Win32_LogicalDiskToPartition)
  $list = @()
  foreach ($ld in $lds) {
    if ([int]$ld.DriveType -notin @(2, 3)) { continue }
    $partId = ""
    $link = $a1 | Where-Object { $_.Dependent -and $_.Dependent.DeviceID -eq $ld.DeviceID } | Select-Object -First 1
    if ($link -and $link.Antecedent) { $partId = [string]$link.Antecedent.DeviceID }
    $part = $parts | Where-Object { $_.DeviceID -eq $partId } | Select-Object -First 1
    $phys = $null
    if ($part) { $phys = $disks | Where-Object { [int]$_.Index -eq [int]$part.DiskIndex } | Select-Object -First 1 }
    $media = if ($phys) { [string]$phys.MediaType } else { "" }
    $iface = if ($phys) { [string]$phys.InterfaceType } else { "" }
    $model = if ($phys) { [string]$phys.Model } else { "" }
    $cat = "internal"
    if ($media -match "SD" -or $model -match "SDXC|SDHC|SD Card") { $cat = "sd" }
    elseif ([int]$ld.DriveType -eq 2 -or $iface -eq "USB") { $cat = "external" }
    $size = [double]$ld.Size
    $free = [double]$ld.FreeSpace
    $pct = if ($size -gt 0) { [Math]::Round(($size - $free) / $size * 100, 1) } else { 0 }
    $list += [ordered]@{
      letter = [string]$ld.DeviceID
      label = [string]$ld.VolumeName
      fileSystem = [string]$ld.FileSystem
      driveType = [int]$ld.DriveType
      mediaType = $media
      interfaceType = $iface
      model = $model
      category = $cat
      size = $size
      free = $free
      used = ($size - $free)
      percent = $pct
    }
  }
  $res.disks = $list
  $res.ok = $true
} catch {
  $res.error = $_.Exception.Message
}
$res | ConvertTo-Json -Compress -Depth 8
`;

// 同一脚本只在内容变化时写一次文件：避免快速连续调用时后一次写入覆盖前一次正在读取的 .ps1
const scriptContentCache = new Map();
function scriptFile(name, script) {
  const file = path.join(scriptsDir(), name + '.ps1');
  if (scriptContentCache.get(name) !== script || !fs.existsSync(file)) {
    fs.writeFileSync(file, '\uFEFF' + script, 'utf8');
    scriptContentCache.set(name, script);
  }
  return file;
}

function runPs(name, script, args = [], timeout = 25000) {
  const file = scriptFile(name, script);
  return new Promise((resolve) => {
    execFile('powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', file, ...args],
      { windowsHide: true, timeout, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' },
      (err, stdout, stderr) => {
        const text = String(stdout || '').trim().replace(/^\uFEFF/, '');
        const pos = text.indexOf('{');
        if (pos >= 0) {
          try { return resolve(JSON.parse(text.slice(pos))); } catch (e) { /* 继续报错 */ }
        }
        resolve({ ok: false, error: (err && err.message) || String(stderr || '').trim() || '系统命令执行失败' });
      });
  });
}

// 显示相关 PowerShell 调用串行执行：WMI/DDC/Gamma 共享同一显示通道，并发会互相干扰并导致读回乱序
let displayQueue = Promise.resolve();
function queueDisplay(fn) {
  const task = displayQueue.then(fn, fn);
  displayQueue = task.catch(() => {});
  return task;
}

function displayInfo() { return queueDisplay(() => runPs('sp-display', DISPLAY_PS1, ['-Action', 'get'])); }
function displaySetBrightness(value) {
  const v = Math.max(0, Math.min(100, Math.round(Number(value) || 0)));
  return queueDisplay(() => runPs('sp-display', DISPLAY_PS1, ['-Action', 'set', '-Value', String(v)]));
}
// 退出前端时恢复 Gamma 软件调暗与色彩/护眼色调，避免系统显示效果残留
function displayRestore() {
  return queueDisplay(() =>
    runPs('sp-display', DISPLAY_PS1, ['-Action', 'restore']).then(() =>
      runPs('sp-display-extra', DISPLAY_EXTRA_PS1, ['-Action', 'color', '-Preset', 'standard', '-EyeCare', '0', '-Brightness', '100'])
    )
  );
}

// 音频 PowerShell 调用串行执行，避免快速拖动音量条时并发读回乱序
let audioQueue = Promise.resolve();
function queueAudio(fn) {
  const task = audioQueue.then(fn, fn);
  audioQueue = task.catch(() => {});
  return task;
}

function audioInfo() { return queueAudio(() => runPs('sp-audio', AUDIO_PS1, ['-Action', 'get'])); }
function audioSetVolume(value) {
  const v = Math.max(0, Math.min(100, Math.round(Number(value) || 0)));
  // 与 Win11 一致：调高音量时自动解除静音
  return queueAudio(() => runPs('sp-audio', AUDIO_PS1, ['-Action', 'volume', '-Value', String(v), '-Mute', v > 0 ? '0' : '-1']));
}
function audioSetDevice(id) { return queueAudio(() => runPs('sp-audio', AUDIO_PS1, ['-Action', 'device', '-DeviceId', String(id || '')])); }
function audioSetMute(muted) { return queueAudio(() => runPs('sp-audio', AUDIO_PS1, ['-Action', 'mute', '-Mute', String(muted ? 1 : 0)])); }
function audioSetMicVolume(value) {
  const v = Math.max(0, Math.min(100, Math.round(Number(value) || 0)));
  return queueAudio(() => runPs('sp-audio', AUDIO_PS1, ['-Action', 'mic-volume', '-MicVolume', String(v)]));
}

// 常驻监听系统默认输出设备的音量/静音变更（硬件音量键、系统混音器、其他程序）
let audioWatchChild = null;
let audioWatchHandler = null;
let audioWatchRestartTimer = null;
function audioWatch(onChange, onDefaultChange) {
  audioWatchHandler = { onChange, onDefaultChange };
  if (audioWatchChild) return;
  const file = path.join(scriptsDir(), 'sp-audio-watch.ps1');
  fs.writeFileSync(file, '\uFEFF' + AUDIO_WATCH_PS1, 'utf8');
  const child = spawn('powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', file],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  audioWatchChild = child;
  let buf = '';
  let defaultChanged = false;
  child.stdout.on('data', chunk => {
    buf += String(chunk || '');
    const lines = buf.split(/\r?\n/);
    buf = lines.pop() || '';
    lines.forEach(line => {
      const txt = line.trim();
      const m = /^AUDIO_CHANGE:(\d+):([01])/.exec(txt);
      if (m && typeof audioWatchHandler.onChange === 'function') {
        audioWatchHandler.onChange({ volume: Number(m[1]), muted: m[2] === '1' });
      } else if (txt === 'AUDIO_DEFAULT_CHANGED') {
        defaultChanged = true;
        if (typeof audioWatchHandler.onDefaultChange === 'function') audioWatchHandler.onDefaultChange();
        try { child.kill(); } catch (e) { /* ignore */ }
      }
    });
  });
  child.on('exit', () => {
    if (audioWatchChild !== child) return;
    audioWatchChild = null;
    if (!defaultChanged && audioWatchHandler && !audioWatchRestartTimer) {
      // 进程异常退出时隔一段时间重新挂接，避免通知链路永久失效
      audioWatchRestartTimer = setTimeout(() => {
        audioWatchRestartTimer = null;
        if (audioWatchHandler && !audioWatchChild) audioWatch(audioWatchHandler.onChange, audioWatchHandler.onDefaultChange);
      }, 1500);
    } else if (defaultChanged && audioWatchHandler && !audioWatchChild) {
      audioWatch(audioWatchHandler.onChange, audioWatchHandler.onDefaultChange);
    }
  });
}
function audioWatchStop() {
  audioWatchHandler = null;
  if (audioWatchRestartTimer) { clearTimeout(audioWatchRestartTimer); audioWatchRestartTimer = null; }
  if (audioWatchChild) {
    try { audioWatchChild.kill(); } catch (e) { /* ignore */ }
    audioWatchChild = null;
  }
}

// 实时网络吞吐：读取 Windows 网络接口性能计数器（无需管理员权限）
// Bytes Received/sec 与 Bytes Sent/sec 汇总所有物理网卡，返回字节/秒。
const NETWORK_SPEED_PS1 = `
$res = [ordered]@{ ok = $false; down = 0.0; up = 0.0; error = "" }
try {
  $samples = @(Get-Counter '\\Network Interface(*)\\Bytes Received/sec', '\\Network Interface(*)\\Bytes Sent/sec' -ErrorAction Stop | Select-Object -ExpandProperty CounterSamples)
  $down = 0.0
  $up = 0.0
  foreach ($s in $samples) {
    $p = [string]$s.Path
    if ($p -match 'loopback|teredo|isatap') { continue }
    $v = [double]$s.CookedValue
    if ($p -match 'bytes received/sec') { $down += $v }
    elseif ($p -match 'bytes sent/sec') { $up += $v }
  }
  $res.down = [math]::Round($down, 2)
  $res.up = [math]::Round($up, 2)
  $res.ok = $true
} catch {
  $res.error = $_.Exception.Message
}
$res | ConvertTo-Json -Compress
`;
function networkSpeed() { return runPs('sp-net-speed', NETWORK_SPEED_PS1, [], 15000); }

async function networkInfo() {
  const r = await runPs('sp-network', NETWORK_PS1, ['-Action', 'info']);
  // WinRT Radio 关闭 Wi-Fi 时网卡 AdminStatus 仍可能为 Up，以无线电状态为准同步 UI 开关
  if (r && r.ok) {
    const radio = await wifiRadioInfo();
    if (radio && radio.ok && radio.state) {
      const on = radio.state === 'On';
      r.wifiEnabled = on;
      if (r.wifi) r.wifi.enabled = on;
    }
  }
  return r;
}
function networkScan() { return runPs('sp-network', NETWORK_PS1, ['-Action', 'scan'], 35000); }
function networkConnect(ssid, password) {
  return runPs('sp-network', NETWORK_PS1, ['-Action', 'connect', '-Ssid', String(ssid || ''), '-Password', String(password || '')], 45000);
}
function networkDisconnect() { return runPs('sp-network', NETWORK_PS1, ['-Action', 'disconnect'], 30000); }
function networkForget(ssid) {
  return runPs('sp-network', NETWORK_PS1, ['-Action', 'forget', '-Ssid', String(ssid || '')], 30000);
}
// Win11「设置 → Wi-Fi」开关同源链路：tools/wifi-radio.exe 调用 WinRT Radio.SetStateAsync，
// 由系统 RadioManager 服务代执行，标准用户权限即可，无 UAC、无 PowerShell 窗口。
function wifiRadioCall(enable) {
  return new Promise((resolve) => {
    const exe = path.join(__dirname, '..', 'tools', 'wifi-radio.exe');
    if (!fs.existsSync(exe)) return resolve({ ok: false, error: '缺少 Wi-Fi 无线电助手' });
    execFile(exe, [String(enable)], { windowsHide: true, timeout: 20000, encoding: 'utf8' }, (err, stdout, stderr) => {
      const text = String(stdout || '').trim();
      const pos = text.indexOf('{');
      if (pos >= 0) {
        try { return resolve(JSON.parse(text.slice(pos))); } catch (e) { /* 继续报错 */ }
      }
      resolve({ ok: false, error: (err && err.message) || String(stderr || '').trim() || 'Wi-Fi 无线电调用失败' });
    });
  });
}
function wifiRadioInfo() { return wifiRadioCall(-1); }
async function networkSetWifi(enabled) {
  const e = enabled ? '1' : '0';
  // 1) 优先 WinRT Radio API：标准用户可用，无 UAC、无 PowerShell 窗口
  const radio = await wifiRadioCall(e);
  if (radio && radio.ok) return radio;
  // 2) 已具备管理员权限时，直接切换无线网卡
  const r = await runPs('sp-network', NETWORK_PS1, ['-Action', 'wifi-switch', '-Enable', e], 30000);
  if (r && r.ok) return r;
  // 3) 最后回退到静默 UAC 提权（隐藏 PowerShell 窗口，仅保留系统 UAC 确认）
  return runPs('sp-network-elevate', NETWORK_ELEVATE_PS1, ['-Enable', e], 60000);
}

function storageInfo() { return runPs('sp-storage', STORAGE_PS1, [], 30000); }

// 读取 CPU/机身温度：性能计数器 Thermal Zone Information（无需管理员）→ ACPI 热区（CIM → 旧 WMI）
// → Libre/Open Hardware Monitor WMI → HWiNFO 日志 → Win32_TemperatureProbe。
// 均无读数（硬件未开放热区）时返回 ok:false，前端显示 "--°C" 占位，不伪造温度。
const TEMP_PS1 = `
$out = [ordered]@{ ok = $false; celsius = -1; source = "" }
$vals = @()
try {
  $c = Get-Counter '\\Thermal Zone Information(*)\\Temperature' -ErrorAction Stop
  $temps = @()
  foreach ($s in @($c.CounterSamples)) {
    $raw = [double]$s.CookedValue
    $celsius = if ($raw -gt 200) { $raw - 273.15 } else { $raw }
    if ($celsius -gt 0 -and $celsius -lt 150) { $temps += $celsius }
  }
  if ($temps.Count) {
    $vals += [math]::Round(($temps | Measure-Object -Maximum).Maximum, 0)
    $out.source = "perfmon"
  }
} catch {}
if (-not $vals.Count) {
  try {
    $z = @(Get-CimInstance -Namespace root/wmi -ClassName MSAcpi_ThermalZoneTemperature -ErrorAction Stop)
    foreach ($item in $z) {
      $raw = [double]$item.CurrentTemperature
      if ($raw -gt 2000) { $vals += [math]::Round($raw / 10.0 - 273.15, 0) }
    }
    if ($vals.Count) { $out.source = "acpi" }
  } catch {}
}
if (-not $vals.Count) {
  try {
    $z = @(Get-WmiObject -Namespace root\\wmi -Class MSAcpi_ThermalZoneTemperature -ErrorAction Stop)
    foreach ($item in $z) {
      $raw = [double]$item.CurrentTemperature
      if ($raw -gt 2000) { $vals += [math]::Round($raw / 10.0 - 273.15, 0) }
    }
    if ($vals.Count) { $out.source = "acpi-wmi" }
  } catch {}
}
if (-not $vals.Count) {
  foreach ($ns in @('root/LibreHardwareMonitor', 'root/OpenHardwareMonitor')) {
    try {
      $s = @(Get-CimInstance -Namespace $ns -ClassName Sensor -ErrorAction Stop | Where-Object { $_.Value -ne $null -and $_.Name -match 'CPU|Package|Tctl|Tdie|Core' })
      foreach ($item in $s) {
        $v = [double]$item.Value
        if ($v -gt 0 -and $v -lt 150) { $vals += [math]::Round($v, 0) }
      }
      if ($vals.Count) { $out.source = $ns; break }
    } catch {}
  }
}
if (-not $vals.Count) {
  foreach ($csv in @("$env:ProgramFiles\\HWiNFO64\\HWiNFO64.SensorValues", "$env:ProgramFiles (x86)\\HWiNFO32\\HWiNFO32.SensorValues")) {
    try {
      if (Test-Path $csv) {
        $rows = @(Import-Csv -Path $csv -ErrorAction Stop)
        $cols = $rows[0].PSObject.Properties.Name | Where-Object { $_ -match 'CPU.*(Package|Tctl|Tdie|Temp)|Package.*Temp' }
        foreach ($col in $cols) {
          $v = 0
          if ([double]::TryParse([string]$rows[-1].$col, [ref]$v) -and $v -gt 0 -and $v -lt 150) { $vals += [math]::Round($v, 0) }
        }
        if ($vals.Count) { $out.source = "hwinfo"; break }
      }
    } catch {}
  }
}
if (-not $vals.Count) {
  try {
    $p = @(Get-CimInstance -ClassName Win32_TemperatureProbe -ErrorAction Stop | Where-Object { $_.CurrentReading -ne $null })
    foreach ($item in $p) {
      $raw = [double]$item.CurrentReading
      $c = if ($raw -gt 1000) { $raw / 10.0 - 273.15 } else { $raw / 10.0 }
      if ($c -gt 0 -and $c -lt 150) { $vals += [math]::Round($c, 0) }
    }
    if ($vals.Count) { $out.source = "probe" }
  } catch {}
}
if ($vals.Count) {
  $out.celsius = [int][math]::Round(($vals | Measure-Object -Average).Average)
  $out.ok = $true
}
$out | ConvertTo-Json -Compress
`;
function systemTemp() { return runPs('sp-temp', TEMP_PS1, [], 15000); }

// 关于页真实硬件与系统信息：OS / CPU / GPU / 内存 / 存储 / 屏幕 / 序列号（无需管理员）
const DEVICE_PS1 = `param()
${PS_BODY}$out = [ordered]@{ ok = $false; os = ""; cpu = ""; gpu = ""; memory = ""; storage = ""; screen = ""; sn = ""; model = ""; error = "" }
try {
  $os = @(Get-CimInstance Win32_OperatingSystem | Select-Object -First 1)
  if ($os.Count) {
    $caption = [string]$os[0].Caption
    $caption = $caption -replace "\\s+", " "
    $build = [string]$os[0].BuildNumber
    $arch = [string]$os[0].OSArchitecture
    $out.os = ($caption + " " + $build + " " + $arch).Trim()
  }
  $cpu = @(Get-CimInstance Win32_Processor | Select-Object -First 1)
  if ($cpu.Count) { $out.cpu = (([string]$cpu[0].Name) -replace "\\s+", " ").Trim() }
  $gpus = @(Get-CimInstance Win32_VideoController | Where-Object { $_.Name -and [string]$_.Name -notmatch "Remote Display|Basic Display" } | Select-Object -First 1)
  if (-not $gpus.Count) { $gpus = @(Get-CimInstance Win32_VideoController | Where-Object { $_.Name } | Select-Object -First 1) }
  $gpu = if ($gpus.Count) { $gpus[0] } else { $null }
  if ($gpu) {
    $out.gpu = (([string]$gpu.Name) -replace "\\s+", " ").Trim()
    $w = [int]$gpu.CurrentHorizontalResolution
    $h = [int]$gpu.CurrentVerticalResolution
    $hz = [int][Math]::Round([double]$gpu.CurrentRefreshRate)
    if ($w -gt 0 -and $h -gt 0) { $out.screen = "$w×$h" + $(if ($hz -gt 0) { " $hz Hz" } else { "" }) }
  }
  $cs = @(Get-CimInstance Win32_ComputerSystem | Select-Object -First 1)
  if ($cs.Count) {
    $out.model = (([string]$cs[0].Model) -replace "\\s+", " ").Trim()
  }
  # 全量物理内存：汇总全部内存条容量，避免系统可见内存被硬件保留后少报（如 32 GB 显示 31 GB）
  $sticks = @(Get-CimInstance Win32_PhysicalMemory)
  $sumBytes = 0.0
  foreach ($s in $sticks) { $sumBytes += [double]$s.Capacity }
  if ($sumBytes -le 0 -and $cs.Count) { $sumBytes = [double]$cs[0].TotalPhysicalMemory }
  if ($sumBytes -gt 0) {
    $gb = [Math]::Round($sumBytes / 1GB, 0)
    if ($gb -gt 0) { $out.memory = "$gb GB" }
  }
  $mem = @($sticks | Select-Object -First 1)
  if ($mem.Count -and [int]$mem[0].SMBIOSMemoryType -ge 20) {
    $types = @{ 20 = "DDR"; 21 = "DDR2"; 24 = "DDR3"; 26 = "DDR4"; 27 = "LPDDR"; 28 = "LPDDR3"; 29 = "LPDDR4"; 30 = "LPDDR4X"; 31 = "LPDDR5"; 32 = "LPDDR5X"; 34 = "DDR5" }
    $t = $types[[int]$mem[0].SMBIOSMemoryType]
    if ($t -and $out.memory) { $out.memory = $out.memory + " " + $t }
  }
  $disk = @(Get-CimInstance Win32_DiskDrive | Where-Object { [double]$_.Size -gt 0 } | Sort-Object Size -Descending | Select-Object -First 1)
  if ($disk.Count) {
    $size = [double]$disk[0].Size
    $label = if ($size -ge 1TB) { "$([Math]::Round($size / 1TB, 1)) TB" } else { "$([Math]::Round($size / 1GB, 0)) GB" }
    $media = [string]$disk[0].MediaType
    $model = [string]$disk[0].Model
    if ($media -match "SSD|Solid" -or $model -match "SSD|NVMe") { $label = $label + " SSD" }
    $out.storage = $label
  }
  $bios = @(Get-CimInstance Win32_BIOS | Select-Object -First 1)
  if ($bios.Count) { $out.sn = (([string]$bios[0].SerialNumber) -replace "\\s+", "").Trim() }
  if (-not $out.sn) {
    $prod = @(Get-CimInstance Win32_ComputerSystemProduct | Select-Object -First 1)
    if ($prod.Count) { $out.sn = (([string]$prod[0].UUID) -replace "\\s+", "").Trim() }
  }
  $out.ok = $true
} catch { $out.error = $_.Exception.Message }
$out | ConvertTo-Json -Compress
`;
function deviceInfo() { return runPs('sp-device', DEVICE_PS1, [], 15000); }

// 系统电源 TDP：探测掌机厂商真实写入通道（ryzenadj / 厂商 WMI），
// 无硬件接口时明确返回 supported=false，由前端仅保存档位并同步状态栏模式。
const POWER_TDP_PS1 = `param([int]$Watts = 28, [string]$ToolsDir = "")
${PS_BODY}$res = [ordered]@{ ok = $false; applied = $false; supported = $false; method = ""; watts = $Watts; error = "" }
try {
  $limit = [int]([Math]::Round($Watts * 1000))
  if ($ToolsDir) {
    $adj = Join-Path $ToolsDir "ryzenadj.exe"
    if (Test-Path -LiteralPath $adj) {
      & $adj ("--stapm-limit=" + $limit) ("--fast-limit=" + $limit) ("--slow-limit=" + $limit) 2>&1 | Out-Null
      if ($LASTEXITCODE -eq 0) {
        $res.ok = $true; $res.applied = $true; $res.supported = $true; $res.method = "ryzenadj"
        $res | ConvertTo-Json -Compress; exit 0
      }
    }
  }
  $wmis = @(
    @{ ns = "root\\WMI"; cls = "AMDPowerControl"; prop = "TDP" },
    @{ ns = "root\\WMI"; cls = "ASUSPowerControl"; prop = "TDP" },
    @{ ns = "root\\WMI"; cls = "GpdPowerControl"; prop = "TDP" },
    @{ ns = "root\\WMI"; cls = "OneXPlayerPowerControl"; prop = "TDP" },
    @{ ns = "root\\WMI"; cls = "AyaneoPowerControl"; prop = "TDP" }
  )
  foreach ($w in $wmis) {
    try {
      $inst = @(Get-CimInstance -Namespace $w.ns -ClassName $w.cls -ErrorAction Stop)
      if ($inst.Count -gt 0) {
        Set-CimInstance -InputObject $inst[0] -Property @{ $w.prop = $Watts } -ErrorAction Stop
        $res.ok = $true; $res.applied = $true; $res.supported = $true; $res.method = $w.cls
        $res | ConvertTo-Json -Compress; exit 0
      }
    } catch { continue }
  }
  $res.ok = $true
} catch { $res.error = $_.Exception.Message }
$res | ConvertTo-Json -Compress
`;
function powerSetTdp(watts, toolsDir = '') {
  const w = Math.max(8, Math.min(28, Math.round(Number(watts) || 28)));
  return runPs('sp-power-tdp', POWER_TDP_PS1, ['-Watts', String(w), '-ToolsDir', String(toolsDir || '')], 15000);
}

// 显示页扩展能力：真实分辨率/刷新率模式读写、色彩与护眼 Gamma、HDR 状态、动态刷新率
const DISPLAY_EXTRA_PS1 = `param([string]$Action = "modes", [int]$Width = 0, [int]$Height = 0, [int]$Refresh = 0,
  [string]$Preset = "standard", [int]$EyeCare = 0, [int]$Brightness = 100, [int]$Enable = 0)
${PS_BODY}$out = [ordered]@{ ok = $false; action = $Action; error = "" }
$cs = @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public static class NebulaDisplayExtra {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct DEVMODE {
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmDeviceName;
    public ushort dmSpecVersion; public ushort dmDriverVersion; public ushort dmSize; public ushort dmDriverExtra;
    public uint dmFields; public int dmPositionX; public int dmPositionY;
    public uint dmDisplayOrientation; public uint dmDisplayFixedOutput;
    public short dmColor; public short dmDuplex; public short dmYResolution; public short dmTTOption; public short dmCollate;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmFormName;
    public ushort dmLogPixels; public uint dmBitsPerPel; public uint dmPelsWidth; public uint dmPelsHeight;
    public uint dmDisplayFlags; public uint dmDisplayFrequency;
    public uint dmICMMethod; public uint dmICMIntent; public uint dmMediaType; public uint dmDitherType;
    public uint dmReserved1; public uint dmReserved2; public uint dmPanningWidth; public uint dmPanningHeight;
  }
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool EnumDisplaySettings(string dev, int num, ref DEVMODE dm);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int ChangeDisplaySettingsEx(string dev, ref DEVMODE dm, IntPtr hwnd, uint flags, IntPtr lParam);
  const uint DM_PELSWIDTH = 0x00080000, DM_PELSHEIGHT = 0x00100000, DM_DISPLAYFREQUENCY = 0x00400000;
  const uint CDS_UPDATEREGISTRY = 0x00000001, CDS_TEST = 0x00000002;

  public static string Modes() {
    var seen = new HashSet<string>();
    var list = new List<string>();
    DEVMODE cur = new DEVMODE(); cur.dmSize = (ushort)Marshal.SizeOf(typeof(DEVMODE));
    bool curOk = EnumDisplaySettings(null, -1, ref cur);
    for (int i = 0; ; i++) {
      DEVMODE dm = new DEVMODE(); dm.dmSize = (ushort)Marshal.SizeOf(typeof(DEVMODE));
      if (!EnumDisplaySettings(null, i, ref dm)) break;
      if (dm.dmPelsWidth < 640 || dm.dmPelsHeight < 480 || dm.dmDisplayFrequency < 24) continue;
      string key = dm.dmPelsWidth + "x" + dm.dmPelsHeight + "@" + dm.dmDisplayFrequency;
      if (seen.Add(key)) list.Add("{\\"w\\":" + dm.dmPelsWidth + ",\\"h\\":" + dm.dmPelsHeight + ",\\"hz\\":" + dm.dmDisplayFrequency + "}");
    }
    string c = curOk ? ("{\\"w\\":" + cur.dmPelsWidth + ",\\"h\\":" + cur.dmPelsHeight + ",\\"hz\\":" + cur.dmDisplayFrequency + "}") : "null";
    return "{\\"current\\":" + c + ",\\"modes\\":[" + string.Join(",", list.ToArray()) + "]}";
  }

  public static string SetMode(int w, int h, int hz) {
    DEVMODE dm = new DEVMODE(); dm.dmSize = (ushort)Marshal.SizeOf(typeof(DEVMODE));
    if (!EnumDisplaySettings(null, -1, ref dm)) return "{\\"ok\\":false,\\"error\\":\\"读取当前显示模式失败\\"}";
    dm.dmFields = DM_PELSWIDTH | DM_PELSHEIGHT | DM_DISPLAYFREQUENCY;
    dm.dmPelsWidth = (uint)w; dm.dmPelsHeight = (uint)h; dm.dmDisplayFrequency = (uint)hz;
    int test = ChangeDisplaySettingsEx(null, ref dm, IntPtr.Zero, CDS_TEST, IntPtr.Zero);
    if (test != 0) return "{\\"ok\\":false,\\"error\\":\\"当前显示器不支持该模式 (code " + test + ")\\"}";
    int r = ChangeDisplaySettingsEx(null, ref dm, IntPtr.Zero, CDS_UPDATEREGISTRY, IntPtr.Zero);
    return r == 0 ? "{\\"ok\\":true}" : "{\\"ok\\":false,\\"error\\":\\"切换显示模式失败 (code " + r + ")\\"}";
  }

  [DllImport("user32.dll")] static extern IntPtr GetDC(IntPtr hWnd);
  [DllImport("user32.dll")] static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);
  [DllImport("gdi32.dll")] static extern bool SetDeviceGammaRamp(IntPtr hDC, IntPtr lpRamp);
  [DllImport("gdi32.dll")] static extern bool GetDeviceGammaRamp(IntPtr hDC, IntPtr lpRamp);

  public static bool GammaSupported() {
    IntPtr dc = GetDC(IntPtr.Zero);
    if (dc == IntPtr.Zero) return false;
    IntPtr buf = Marshal.AllocHGlobal(768 * sizeof(short));
    bool ok = GetDeviceGammaRamp(dc, buf);
    Marshal.FreeHGlobal(buf);
    ReleaseDC(IntPtr.Zero, dc);
    return ok;
  }

  public static bool SetGammaTint(double pct, string preset, bool eyeCare) {
    double f = Math.Max(0.05, Math.Min(1.0, pct));
    double rr = 1, gg = 1, bb = 1, gm = 1.0;
    if (preset == "vivid") { rr = 1.06; gg = 1.01; bb = 1.05; gm = 1.10; }
    else if (preset == "cool") { rr = 0.95; gg = 0.99; bb = 1.08; }
    else if (preset == "warm") { rr = 1.06; gg = 1.00; bb = 0.90; }
    if (eyeCare) { gg *= 0.96; bb *= 0.86; }
    var ramp = new short[768];
    for (int c = 0; c < 3; c++) {
      double mul = c == 0 ? rr : (c == 1 ? gg : bb);
      for (int i = 0; i < 256; i++) {
        double v = Math.Pow(i / 255.0, gm) * mul * f;
        ramp[c * 256 + i] = unchecked((short)(ushort)Math.Min(65535, Math.Max(0, Math.Round(v * 65535))));
      }
    }
    IntPtr dc = GetDC(IntPtr.Zero);
    if (dc == IntPtr.Zero) return false;
    IntPtr buf = Marshal.AllocHGlobal(ramp.Length * sizeof(short));
    Marshal.Copy(ramp, 0, buf, ramp.Length);
    bool ok = SetDeviceGammaRamp(dc, buf);
    Marshal.FreeHGlobal(buf);
    ReleaseDC(IntPtr.Zero, dc);
    return ok;
  }

  [StructLayout(LayoutKind.Sequential)] public struct LUID { public uint LowPart; public int HighPart; }
  [StructLayout(LayoutKind.Sequential)] public struct CONFIG_HEADER {
    public uint type; public int size; public LUID adapterId; public uint id;
  }
  [StructLayout(LayoutKind.Sequential)] public struct ADVANCED_COLOR_INFO {
    public CONFIG_HEADER header; public uint value; public uint colorEncoding; public int bitsPerColorChannel;
  }
  [StructLayout(LayoutKind.Sequential)] public struct ADVANCED_COLOR_STATE {
    public CONFIG_HEADER header; public uint value;
  }
  [StructLayout(LayoutKind.Sequential)] public struct RATIONAL { public uint Numerator; public uint Denominator; }
  [StructLayout(LayoutKind.Sequential)] public struct PATH_SOURCE_INFO {
    public LUID adapterId; public uint id; public uint modeInfoIdx; public uint statusFlags;
  }
  [StructLayout(LayoutKind.Sequential)] public struct PATH_TARGET_INFO {
    public LUID adapterId; public uint id; public uint modeInfoIdx; public uint outputTechnology;
    public uint rotation; public uint scaling; public RATIONAL refreshRate; public uint scanLineOrdering;
    public bool targetAvailable; public uint statusFlags;
  }
  [StructLayout(LayoutKind.Sequential)] public struct PATH_INFO {
    public PATH_SOURCE_INFO sourceInfo; public PATH_TARGET_INFO targetInfo; public uint flags;
  }
  [StructLayout(LayoutKind.Sequential)] public struct MODE_INFO {
    public uint infoType; public uint id; public LUID adapterId;
    [MarshalAs(UnmanagedType.ByValArray, SizeConst = 40)] public byte[] extra;
  }
  [DllImport("user32.dll")] static extern int GetDisplayConfigBufferSizes(uint flags, out int pc, out int mc);
  [DllImport("user32.dll")] static extern int QueryDisplayConfig(uint flags, ref int pc, [Out] PATH_INFO[] paths, ref int mc, [Out] MODE_INFO[] modes, IntPtr topology);
  [DllImport("user32.dll")] static extern int DisplayConfigGetDeviceInfo(ref ADVANCED_COLOR_INFO info);
  [DllImport("user32.dll")] static extern int DisplayConfigSetDeviceInfo(ref ADVANCED_COLOR_STATE state);

  static LUID PrimaryTarget(out uint targetId) {
    int pc = 0, mc = 0;
    int r = GetDisplayConfigBufferSizes(2, out pc, out mc);
    if (r != 0 || pc == 0) throw new Exception("GetDisplayConfigBufferSizes=" + r);
    var paths = new PATH_INFO[pc]; var modes = new MODE_INFO[mc];
    r = QueryDisplayConfig(2, ref pc, paths, ref mc, modes, IntPtr.Zero);
    if (r != 0 || pc == 0) throw new Exception("QueryDisplayConfig=" + r);
    targetId = paths[0].targetInfo.id;
    return paths[0].targetInfo.adapterId;
  }

  public static string Hdr() {
    uint id; var luid = PrimaryTarget(out id);
    var info = new ADVANCED_COLOR_INFO();
    info.header.type = 9; info.header.size = Marshal.SizeOf(typeof(ADVANCED_COLOR_INFO));
    info.header.adapterId = luid; info.header.id = id;
    int r = DisplayConfigGetDeviceInfo(ref info);
    if (r != 0) return "{\\"supported\\":false,\\"enabled\\":false,\\"error\\":\\"code " + r + "\\"}";
    return "{\\"supported\\":" + ((info.value & 1) != 0 ? "true" : "false") + ",\\"enabled\\":" + ((info.value & 2) != 0 ? "true" : "false") + "}";
  }

  public static string SetHdr(bool on) {
    uint id; var luid = PrimaryTarget(out id);
    var info = new ADVANCED_COLOR_INFO();
    info.header.type = 9; info.header.size = Marshal.SizeOf(typeof(ADVANCED_COLOR_INFO));
    info.header.adapterId = luid; info.header.id = id;
    int r = DisplayConfigGetDeviceInfo(ref info);
    if (r != 0 || (info.value & 1) == 0) return "{\\"ok\\":false,\\"error\\":\\"当前显示器不支持 HDR\\"}";
    var st = new ADVANCED_COLOR_STATE();
    st.header.type = 10; st.header.size = Marshal.SizeOf(typeof(ADVANCED_COLOR_STATE));
    st.header.adapterId = luid; st.header.id = id;
    st.value = (uint)((info.value & ~2u) | (on ? 2u : 0u));
    r = DisplayConfigSetDeviceInfo(ref st);
    return r == 0 ? "{\\"ok\\":true,\\"enabled\\":" + (on ? "true" : "false") + "}" : "{\\"ok\\":false,\\"error\\":\\"设置 HDR 失败 (code " + r + ")\\"}";
  }
}
'@
try {
  Add-Type -TypeDefinition $cs -ErrorAction Stop
  switch ($Action) {
    "modes" {
      $m = [NebulaDisplayExtra]::Modes() | ConvertFrom-Json
      $out.ok = $true
      $out.current = $m.current
      $out.modes = @($m.modes)
      $out.maxHz = if ($m.modes.Count) { ($m.modes | Measure-Object -Property hz -Maximum).Maximum } else { 0 }
      $out.vrr = 0
      try {
        $v = Get-ItemProperty -Path "HKLM:\\SYSTEM\\CurrentControlSet\\Control\\GraphicsDrivers" -Name EnableDynamicRefreshRate -ErrorAction Stop
        $out.vrr = [int]$v.EnableDynamicRefreshRate
      } catch {}
    }
    "caps" {
      $m = [NebulaDisplayExtra]::Modes() | ConvertFrom-Json
      $out.ok = $true
      $out.current = $m.current
      $out.modes = @($m.modes)
      $out.maxHz = if ($m.modes.Count) { ($m.modes | Measure-Object -Property hz -Maximum).Maximum } else { 0 }
      $out.gamma = [bool][NebulaDisplayExtra]::GammaSupported()
      $out.vrr = 0
      try {
        $v = Get-ItemProperty -Path "HKLM:\\SYSTEM\\CurrentControlSet\\Control\\GraphicsDrivers" -Name EnableDynamicRefreshRate -ErrorAction Stop
        $out.vrr = [int]$v.EnableDynamicRefreshRate
      } catch {}
      $h = [NebulaDisplayExtra]::Hdr() | ConvertFrom-Json
      $out.hdrSupported = [bool]$h.supported
      $out.hdrEnabled = [bool]$h.enabled
    }
    "set-mode" {
      $r = [NebulaDisplayExtra]::SetMode($Width, $Height, $Refresh) | ConvertFrom-Json
      $out.ok = [bool]$r.ok
      if ($r.error) { $out.error = $r.error }
    }
    "color" {
      $ok = [NebulaDisplayExtra]::SetGammaTint($Brightness, $Preset, ($EyeCare -eq 1))
      $out.ok = [bool]$ok
      if (-not $ok) { $out.error = "SetDeviceGammaRamp 失败" }
    }
    "hdr" {
      if ($Enable -lt 0) {
        $r = [NebulaDisplayExtra]::Hdr() | ConvertFrom-Json
        $out.supported = [bool]$r.supported
        $out.enabled = [bool]$r.enabled
        if ($r.error) { $out.error = $r.error }
        $out.ok = $true
      } else {
        $r = [NebulaDisplayExtra]::SetHdr($Enable -eq 1) | ConvertFrom-Json
        $out.ok = [bool]$r.ok
        if ($r.ok) { $out.enabled = ($Enable -eq 1) }
        if ($r.error) { $out.error = $r.error }
      }
    }
    "vrr" {
      $key = "HKLM:\\SYSTEM\\CurrentControlSet\\Control\\GraphicsDrivers"
      if ($Enable -lt 0) {
        try {
          $v = Get-ItemProperty -Path $key -Name EnableDynamicRefreshRate -ErrorAction Stop
          $out.vrr = [int]$v.EnableDynamicRefreshRate
        } catch { $out.vrr = 0 }
        $out.ok = $true
      } else {
        try {
          Set-ItemProperty -Path $key -Name EnableDynamicRefreshRate -Value ([int]($Enable -eq 1)) -Type DWord -ErrorAction Stop
          $out.vrr = [int]($Enable -eq 1)
          $out.ok = $true
        } catch {
          $out.ok = $false
          $out.elevated = $true
          $out.error = "需要管理员权限"
        }
      }
    }
  }
} catch { $out.error = $_.Exception.Message }
$out | ConvertTo-Json -Compress -Depth 6
`;

const VRR_ELEVATE_PS1 = `param([int]$Enable = 1)
${PS_BODY}$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$resultPath = Join-Path $dir "sp-vrr-elevate-result.json"
$json = '{"ok":false,"error":"动态刷新率设置失败"}'
try {
  Set-ItemProperty -Path "HKLM:\\SYSTEM\\CurrentControlSet\\Control\\GraphicsDrivers" -Name EnableDynamicRefreshRate -Value $Enable -Type DWord -ErrorAction Stop
  $json = '{"ok":true,"vrr":' + $Enable + '}'
} catch { $json = '{"ok":false,"error":"UAC 已取消或写入失败"}' }
$json | Set-Content -LiteralPath $resultPath -Encoding UTF8 -Force
$json
`;

function displayModes() { return queueDisplay(() => runPs('sp-display-extra', DISPLAY_EXTRA_PS1, ['-Action', 'modes'], 20000)); }
function displaySetMode(w, h, hz) {
  return queueDisplay(() => runPs('sp-display-extra', DISPLAY_EXTRA_PS1, ['-Action', 'set-mode', '-Width', String(Math.round(Number(w) || 0)), '-Height', String(Math.round(Number(h) || 0)), '-Refresh', String(Math.round(Number(hz) || 0))], 25000));
}
function displaySetColor(opts = {}) {
  return queueDisplay(() => runPs('sp-display-extra', DISPLAY_EXTRA_PS1, ['-Action', 'color', '-Preset', String(opts.preset || 'standard'), '-EyeCare', opts.eyeCare ? '1' : '0', '-Brightness', String(Math.max(5, Math.min(100, Math.round(Number(opts.brightness) || 100))))], 20000));
}
function displayHdr(enable) {
  return queueDisplay(() => runPs('sp-display-extra', DISPLAY_EXTRA_PS1, ['-Action', 'hdr', '-Enable', enable === undefined || enable === null ? '-1' : (enable ? '1' : '0')], 20000));
}
function displayVrr(enable, elevated = false) {
  if (elevated) {
    // 提权脚本写结果文件后由主进程读取
    return queueDisplay(() => runPs('sp-vrr-elevate', VRR_ELEVATE_PS1, ['-Enable', enable ? '1' : '0'], 60000));
  }
  return queueDisplay(() => runPs('sp-display-extra', DISPLAY_EXTRA_PS1, ['-Action', 'vrr', '-Enable', enable === undefined || enable === null ? '-1' : (enable ? '1' : '0')], 20000));
}

// 一次性汇总当前屏幕能力，前端据此隐藏不支持的选项
function displayCaps() {
  return queueDisplay(async () => {
    const info = await runPs('sp-display', DISPLAY_PS1, ['-Action', 'get']);
    const caps = await runPs('sp-display-extra', DISPLAY_EXTRA_PS1, ['-Action', 'caps'], 20000);
    const modes = Array.isArray(caps.modes) ? caps.modes : [];
    const hzSet = [], resSet = [];
    modes.forEach(m => {
      if (!hzSet.includes(m.hz)) hzSet.push(m.hz);
      const key = m.w + 'x' + m.h;
      if (!resSet.includes(key)) resSet.push(key);
    });
    return {
      ok: true,
      brightness: !!(info && info.ok && info.supported),
      brightnessMethod: (info && info.method) || '',
      brightnessValue: info && info.brightness,
      gamma: !!caps.gamma,
      modes,
      current: caps.current || null,
      maxHz: Number(caps.maxHz) || 0,
      vrrState: Number(caps.vrr) || 0,
      hdr: !!caps.hdrSupported,
      hdrEnabled: !!caps.hdrEnabled
    };
  });
}

module.exports = {
  displayInfo, displaySetBrightness, displayRestore, displayCaps,
  displayModes, displaySetMode, displaySetColor, displayHdr, displayVrr,
  audioInfo, audioSetVolume, audioSetDevice, audioSetMute, audioSetMicVolume, audioWatch, audioWatchStop,
  networkInfo, networkSpeed, networkScan, networkConnect, networkDisconnect, networkForget, networkSetWifi, wifiRadioInfo,
  storageInfo, systemTemp, deviceInfo, powerSetTdp
};
