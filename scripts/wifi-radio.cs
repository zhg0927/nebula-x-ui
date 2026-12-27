// Win11「设置 → Wi-Fi」开关同源链路：WinRT Radio.SetStateAsync
// 由系统 RadioManager 服务代执行，标准用户权限即可，无需 UAC 与 PowerShell 窗口。
// 用法：wifi-radio.exe [1|0|-1]  1=开启 0=关闭 -1=仅查询
using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading;
using Windows.Devices.Radios;
using Windows.Foundation;

internal static class WifiRadioCli
{
    private static int Main(string[] args)
    {
        try
        {
            int enable = -1;
            if (args.Length > 0) int.TryParse(args[0], out enable);

            IReadOnlyList<Radio> radios = Wait(Radio.GetRadiosAsync());
            Radio[] wifi = radios.Where(r => r.Kind == RadioKind.WiFi).ToArray();
            if (wifi.Length == 0) throw new InvalidOperationException("未检测到 Wi-Fi 无线电");

            RadioState target = enable == 1 ? RadioState.On : RadioState.Off;
            int changed = 0;
            string state = "";
            foreach (Radio r in wifi)
            {
                if (enable >= 0 && r.State != target)
                {
                    RadioAccessStatus access = Wait(r.SetStateAsync(target));
                    if (access != RadioAccessStatus.Allowed)
                        throw new InvalidOperationException("Wi-Fi 开关被系统拒绝：" + access);
                    changed++;
                }
                state = r.State.ToString();
            }
            Console.WriteLine("{\"ok\":true,\"changed\":" + changed + ",\"state\":\"" + Escape(state) + "\",\"error\":\"\"}");
            return 0;
        }
        catch (Exception ex)
        {
            Console.WriteLine("{\"ok\":false,\"changed\":0,\"state\":\"\",\"error\":\"" + Escape(ex.Message) + "\"}");
            return 0;
        }
    }

    private static T Wait<T>(IAsyncOperation<T> op)
    {
        while (op.Status == AsyncStatus.Started) Thread.Sleep(20);
        if (op.Status != AsyncStatus.Completed)
            throw new InvalidOperationException("WinRT 异步操作失败：" + op.Status + " " + op.ErrorCode);
        return op.GetResults();
    }

    private static string Escape(string s)
    {
        if (s == null) return "";
        var sb = new System.Text.StringBuilder();
        foreach (char c in s)
        {
            if (c == '\\' || c == '"') sb.Append('\\').Append(c);
            else if (c == '\r') sb.Append("\\r");
            else if (c == '\n') sb.Append("\\n");
            else if (c < 0x20) sb.Append("\\u").Append(((int)c).ToString("x4"));
            else sb.Append(c);
        }
        return sb.ToString();
    }
}
