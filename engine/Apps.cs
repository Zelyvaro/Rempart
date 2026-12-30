// Applis ouvertes : celles qui ont une session audio et celles qui ont une fenêtre, regroupées par exécutable.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;

namespace Rempart.Audio
{
    sealed class Proc { public uint Pid, Parent; public string Exe; }
    sealed class Sess { public uint Pid; public int State, Channels; public uint Mask; public ISimpleAudioVolume Vol; public IAudioMeterInformation Meter; }

    sealed class Apps
    {
        // Jamais proposées : leur son contient celui du vocal (écho), ou elles ont lancé toutes les autres (bureau).
        static readonly HashSet<string> Discord = new HashSet<string> { "discord.exe", "discordptb.exe", "discordcanary.exe", "discorddevelopment.exe", "vesktop.exe", "vencorddesktop.exe", "legcord.exe", "armcord.exe" };
        static readonly HashSet<string> Hidden = new HashSet<string> { "explorer.exe", "nacre.exe", "rempart.exe", "rempartaudio.exe", "ledkeeper2.exe", "medalencoder.exe", "textinputhost.exe", "shellexperiencehost.exe", "startmenuexperiencehost.exe", "searchhost.exe", "applicationframehost.exe", "lockapp.exe", "sihost.exe", "svchost.exe", "audiodg.exe", "winlogon.exe", "dwm.exe" };

        readonly IMMDeviceEnumerator en = (IMMDeviceEnumerator)new MMDeviceEnumeratorCom();
        readonly Dictionary<string, string> names = new Dictionary<string, string>();
        readonly Dictionary<string, string> paths = new Dictionary<string, string>();

        /* ───────── Processus ───────── */
        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        struct PROCESSENTRY32 { public int size; public uint usage, pid; public IntPtr heap; public uint module, threads, parent; public int pri; public uint flags; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string exe; }
        [DllImport("kernel32.dll")] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, EntryPoint = "Process32FirstW")] static extern bool Process32First(IntPtr h, ref PROCESSENTRY32 e);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, EntryPoint = "Process32NextW")] static extern bool Process32Next(IntPtr h, ref PROCESSENTRY32 e);
        [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
        [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
        [DllImport("kernel32.dll")] static extern bool GetProcessTimes(IntPtr h, out long created, out long exited, out long kernel, out long user);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool QueryFullProcessImageName(IntPtr h, int flags, StringBuilder sb, ref int size);

        public static Dictionary<uint, Proc> Snapshot()
        {
            var d = new Dictionary<uint, Proc>();
            IntPtr h = CreateToolhelp32Snapshot(2, 0);
            if (h == (IntPtr)(-1)) return d;
            var e = new PROCESSENTRY32 { size = Marshal.SizeOf(typeof(PROCESSENTRY32)) };
            if (Process32First(h, ref e)) do { d[e.pid] = new Proc { Pid = e.pid, Parent = e.parent, Exe = e.exe.ToLowerInvariant() }; } while (Process32Next(h, ref e));
            CloseHandle(h);
            return d;
        }
        static long Created(uint pid)
        {
            IntPtr h = OpenProcess(0x1000, false, pid);
            if (h == IntPtr.Zero) return 0;
            try { return GetProcessTimes(h, out long c, out _, out _, out _) ? c : 0; } finally { CloseHandle(h); }
        }
        /// <summary>Vrai parent : un numéro de processus réutilisé par Windows ne compte pas.</summary>
        static Proc ParentOf(Dictionary<uint, Proc> all, Proc p)
        {
            if (p.Parent == 0 || p.Parent == p.Pid || !all.TryGetValue(p.Parent, out var q)) return null;
            long a = Created(q.Pid), b = Created(p.Pid);
            return a != 0 && b != 0 && a > b ? null : q;
        }
        /// <summary>Processus principal : on remonte tant que le parent est le même exécutable (navigateurs, Spotify).</summary>
        static Proc Root(Dictionary<uint, Proc> all, Proc p)
        {
            for (int i = 0; i < 32; i++) { var q = ParentOf(all, p); if (q == null || q.Exe != p.Exe) break; p = q; }
            return p;
        }
        /// <summary>Exécutables Discord lancés par ce processus : son arbre contiendrait le son du vocal.</summary>
        public static bool ContainsDiscord(Dictionary<uint, Proc> all, uint root)
        {
            return all.Values.Any(x => Discord.Contains(x.Exe) && Inside(all, x.Pid, root));
        }
        static string PathOf(uint pid)
        {
            IntPtr h = OpenProcess(0x1000, false, pid);
            if (h == IntPtr.Zero) return null;
            try { var sb = new StringBuilder(1024); int n = sb.Capacity; return QueryFullProcessImageName(h, 0, sb, ref n) ? sb.ToString() : null; }
            finally { CloseHandle(h); }
        }

        /* ───────── Fenêtres ───────── */
        delegate bool EnumProc(IntPtr h, IntPtr l);
        [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc f, IntPtr l);
        [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
        [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint cmd);
        [DllImport("user32.dll")] static extern int GetWindowTextLength(IntPtr h);
        [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h, int i);
        [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
        [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int a, out int v, int size);

        static HashSet<uint> Windowed()
        {
            var set = new HashSet<uint>();
            EnumWindows((h, l) =>
            {
                if (!IsWindowVisible(h) || GetWindow(h, 4) != IntPtr.Zero || GetWindowTextLength(h) == 0 || (GetWindowLong(h, -20) & 0x80) != 0) return true;
                if (DwmGetWindowAttribute(h, 14, out int cloaked, 4) == 0 && cloaked != 0) return true;
                GetWindowThreadProcessId(h, out uint pid);
                set.Add(pid);
                return true;
            }, IntPtr.Zero);
            return set;
        }

        /* ───────── Sessions audio ───────── */
        public List<Sess> Sessions()
        {
            var list = new List<Sess>();
            if (en.EnumAudioEndpoints(0, CA.DEVICE_STATE_ACTIVE, out var col) != 0 || col == null) return list;
            col.GetCount(out uint n);
            for (uint i = 0; i < n; i++)
            {
                if (col.Item(i, out var dev) != 0 || dev.Activate(ref CA.IID_IAudioSessionManager2, CA.CLSCTX_ALL, IntPtr.Zero, out object o) != 0) continue;
                if (((IAudioSessionManager2)o).GetSessionEnumerator(out var se) != 0 || se.GetCount(out int count) != 0) continue;
                Format(dev, out int ch, out uint mask);
                for (int k = 0; k < count; k++)
                {
                    if (se.GetSession(k, out object s) != 0 || !(s is IAudioSessionControl2 c)) continue;
                    c.GetState(out int st);
                    if (st == 2 || c.IsSystemSoundsSession() == 0 || c.GetProcessId(out uint pid) < 0 || pid == 0) continue;
                    list.Add(new Sess { Pid = pid, State = st, Channels = ch, Mask = mask, Vol = s as ISimpleAudioVolume, Meter = s as IAudioMeterInformation });
                }
            }
            return list;
        }

        /// <summary>Canaux de la sortie (7.1 d'un casque « surround », par exemple).</summary>
        static void Format(IMMDevice dev, out int channels, out uint mask)
        {
            channels = 2; mask = 3;
            if (dev.Activate(ref CA.IID_IAudioClient, CA.CLSCTX_ALL, IntPtr.Zero, out object o) != 0) return;
            if (((IAudioClient)o).GetMixFormat(out IntPtr f) == 0 && f != IntPtr.Zero)
            {
                int n = Marshal.ReadInt16(f, 2);
                if (n > 2 && n <= 8 && (ushort)Marshal.ReadInt16(f, 0) == 0xFFFE) { channels = n; mask = (uint)Marshal.ReadInt32(f, 20); }
                CA.CoTaskMemFree(f);
            }
            Marshal.ReleaseComObject(o);
        }
        public void DefaultFormat(out int channels, out uint mask)
        {
            channels = 2; mask = 3;
            if (en.GetDefaultAudioEndpoint(0, 0, out var dev) == 0 && dev != null) Format(dev, out channels, out mask);
        }

        /// <summary>Sessions du processus et de ses enfants.</summary>
        public List<Sess> SessionsOf(Dictionary<uint, Proc> all, uint root) => Sessions().Where(s => Inside(all, s.Pid, root)).ToList();
        public static bool Inside(Dictionary<uint, Proc> all, uint pid, uint root)
        {
            all.TryGetValue(pid, out var q);
            for (int i = 0; i < 32 && q != null; i++) { if (q.Pid == root) return true; q = ParentOf(all, q); }
            return false;
        }

        /* ───────── Liste ───────── */
        public sealed class Row { public string Key; public uint Pid; public bool Sound, Playing; }

        public List<Row> List()
        {
            var all = Snapshot();
            var rows = new Dictionary<string, Row>();
            void Add(uint pid, bool sound, bool playing)
            {
                if (!all.TryGetValue(pid, out var p) || Discord.Contains(p.Exe) || Hidden.Contains(p.Exe)) return;
                var root = Root(all, p);
                if (!rows.TryGetValue(p.Exe, out var r)) rows[p.Exe] = r = new Row { Key = p.Exe, Pid = root.Pid };
                // Plusieurs instances du même programme : on vise celle qui joue du son.
                if ((playing && !r.Playing) || (sound && !r.Sound)) r.Pid = root.Pid;
                r.Sound |= sound; r.Playing |= playing;
            }
            foreach (var s in Sessions())
            {
                float peak = 0;
                if (s.State == 1 && s.Meter != null) s.Meter.GetPeakValue(out peak);
                Add(s.Pid, true, s.State == 1 && peak > 0.0001f);
            }
            foreach (var pid in Windowed()) Add(pid, false, false);
            return rows.Values.Where(r => !ContainsDiscord(all, r.Pid)).ToList();
        }

        public string Name(Row r)
        {
            if (names.TryGetValue(r.Key, out var n)) return n;
            string path = PathOf(r.Pid), name = null;
            if (path != null) { paths[r.Key] = path; try { name = FileVersionInfo.GetVersionInfo(path).FileDescription; } catch { } }
            if (string.IsNullOrWhiteSpace(name) || name.Length > 40) name = null;
            if (r.Key.StartsWith("fivem")) name = "FiveM";
            switch (r.Key)
            {
                case "chrome.exe": name = "Google Chrome"; break;
                case "msedge.exe": name = "Microsoft Edge"; break;
                case "spotify.exe": name = "Spotify"; break;
                case "firefox.exe": name = "Firefox"; break;
                case "fortniteclient-win64-shipping.exe": name = "Fortnite"; break;
                case "eurotrucks2.exe": name = "Euro Truck Simulator 2"; break;
                case "rocketleague.exe": name = "Rocket League"; break;
                case "microsoft.media.player.exe": name = "Lecteur multimédia"; break;
                case "snippingtool.exe": name = "Outil Capture"; break;
            }
            if (name != null && name.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)) name = name.Substring(0, name.Length - 4);
            if (name == null) { var s = Path.GetFileNameWithoutExtension(r.Key).Replace("-win64-shipping", ""); name = s.Length == 0 ? "Application" : char.ToUpperInvariant(s[0]) + s.Substring(1); }
            return names[r.Key] = name.Trim();
        }

        [DllImport("shell32.dll", CharSet = CharSet.Unicode)] static extern int SHDefExtractIconW(string file, int index, uint flags, out IntPtr large, IntPtr small, uint size);
        [DllImport("user32.dll")] static extern bool DestroyIcon(IntPtr h);
        public string Icon(string key)
        {
            if (!paths.TryGetValue(key, out var path)) return null;
            try
            {
                Bitmap bmp = null;
                if (SHDefExtractIconW(path, 0, 0, out IntPtr h, IntPtr.Zero, 64) == 0 && h != IntPtr.Zero) { using (var i = System.Drawing.Icon.FromHandle(h)) bmp = i.ToBitmap(); DestroyIcon(h); }
                else using (var i = System.Drawing.Icon.ExtractAssociatedIcon(path)) bmp = i.ToBitmap();
                using (bmp) using (var ms = new MemoryStream()) { bmp.Save(ms, ImageFormat.Png); return Convert.ToBase64String(ms.ToArray()); }
            }
            catch { return null; }
        }
    }
}
