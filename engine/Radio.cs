// Radio en ligne (flux MP3) : même sortie que la capture d'une appli, rien ne passe par les haut-parleurs du PC.
// Réception → décodeur MP3 de Windows → 48 kHz stéréo → réserve de quelques secondes → une trame toutes les 20 ms.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;

namespace Rempart.Audio
{
    sealed unsafe class Radio : IDisposable
    {
        const int Rate = 48000, Frame = 960;
        const int Reserve = Rate * 20, Start = Rate * 3 / 2; // 20 s au plus en avance, 1,5 s avant de (re)partir
        static readonly int[] Waits = { 1, 1, 2, 3, 5, 10 };

        readonly string url;
        readonly Mix mix;
        readonly Action<byte[]> onFrame;
        readonly Action<string, string> onTitle; // titre, artiste
        readonly Action<bool> onLive;
        readonly Action<string> log;
        readonly ManualResetEvent quit = new ManualResetEvent(false);
        readonly object gate = new object();
        readonly Thread net, play;

        readonly float[] ring = new float[Reserve * 2];
        long written, read; // en échantillons, depuis le début
        readonly Queue<KeyValuePair<long, string>> titles = new Queue<KeyValuePair<long, string>>();
        volatile HttpWebRequest request;

        public Radio(string url, Func<float, float> gain, Action<byte[]> onFrame, Action<string, string> onTitle, Action<bool> onLive, Action<string> log)
        {
            this.url = url; this.onFrame = onFrame; this.onTitle = onTitle; this.onLive = onLive; this.log = log;
            mix = new Mix(gain);
            net = new Thread(Receive) { IsBackground = true, Name = "radio" };
            play = new Thread(Play) { IsBackground = true, Priority = ThreadPriority.Highest, Name = "radio, envoi" };
            net.Start(); play.Start();
        }

        public void Dispose()
        {
            quit.Set();
            lock (gate) Monitor.PulseAll(gate);
            try { request?.Abort(); } catch { }
            play.Join(500); // la réception finit seule : elle peut attendre une réponse du réseau
        }
        bool Over => quit.WaitOne(0);

        /* ───────── Réception ───────── */
        void Receive()
        {
            int fails = 0; string said = null;
            while (!Over)
            {
                long before = written;
                try { Listen(); }
                catch (Exception e) { if (!Over && e.Message != said) { said = e.Message; log("radio : " + said); } }
                if (Over) return;
                if (written - before > Rate * 10) { fails = 0; said = null; }
                if (quit.WaitOne(Waits[Math.Min(fails++, Waits.Length - 1)] * 1000)) return;
            }
        }

        void Listen()
        {
            var q = (HttpWebRequest)WebRequest.Create(url);
            q.UserAgent = "Rempart"; q.Timeout = 8000; q.ReadWriteTimeout = 8000; q.KeepAlive = false;
            q.Headers["Icy-MetaData"] = "1";
            request = q;
            try
            {
                if (Over) return;
                using (var a = (HttpWebResponse)q.GetResponse())
                using (var s = a.GetResponseStream())
                using (var d = new Mp3(Store))
                {
                    int.TryParse(a.Headers["icy-metaint"], out int every);
                    int left = every;
                    var b = new byte[4096];
                    while (!Over)
                    {
                        int n = s.Read(b, 0, every > 0 ? Math.Min(b.Length, left) : b.Length);
                        if (n <= 0) throw new EndOfStreamException("flux interrompu");
                        d.Feed(b, n);
                        if (every <= 0 || (left -= n) > 0) continue;
                        left = every;
                        int size = s.ReadByte() * 16;
                        if (size < 0) throw new EndOfStreamException("flux interrompu");
                        if (size == 0) continue;
                        var m = new byte[size];
                        for (int i = 0; i < size;) { int k = s.Read(m, i, size - i); if (k <= 0) throw new EndOfStreamException("flux interrompu"); i += k; }
                        lock (gate) titles.Enqueue(new KeyValuePair<long, string>(written, Text(m)));
                    }
                }
            }
            finally { request = null; try { q.Abort(); } catch { } }
        }
        static string Text(byte[] b)
        {
            try { return new UTF8Encoding(false, true).GetString(b).TrimEnd('\0'); }
            catch (DecoderFallbackException) { return Encoding.GetEncoding(1252).GetString(b).TrimEnd('\0'); }
        }

        /// <summary>Réserve pleine : on attend, la radio nous envoie la suite au fur et à mesure.</summary>
        void Store(float l, float r)
        {
            if (written - Interlocked.Read(ref read) >= Reserve)
                lock (gate) while (written - read >= Reserve && !Over) Monitor.Wait(gate, 500);
            int i = (int)(written % Reserve) * 2;
            ring[i] = l; ring[i + 1] = r;
            Interlocked.Increment(ref written);
        }

        /* ───────── Envoi ───────── */
        [DllImport("winmm.dll")] static extern uint timeBeginPeriod(uint ms);
        [DllImport("winmm.dll")] static extern uint timeEndPeriod(uint ms);
        [DllImport("avrt.dll", CharSet = CharSet.Unicode, EntryPoint = "AvSetMmThreadCharacteristicsW")] static extern IntPtr AvSetMmThreadCharacteristics(string name, ref int index);

        void Play()
        {
            timeBeginPeriod(1);
            int task = 0; AvSetMmThreadCharacteristics("Pro Audio", ref task);
            try
            {
                var clock = Stopwatch.StartNew();
                double next = 0; bool going = false; long dry = 0; bool? live = null;
                var f = new float[Frame * 2];
                while (true)
                {
                    int wait = (int)(next - clock.Elapsed.TotalMilliseconds);
                    if (quit.WaitOne(Math.Max(0, wait))) return;
                    double now = clock.Elapsed.TotalMilliseconds;
                    if (now < next) continue;
                    next = now - next > 200 ? now + 20 : next + 20; // PC bloqué un instant : on repart de maintenant
                    long have = Interlocked.Read(ref written) - read;
                    if (!going)
                    {
                        if (have < Start)
                        {
                            // Dix secondes sans rien : la radio est injoignable, on continue d'essayer.
                            if (live != false && now - dry > 10000) { live = false; onLive(false); }
                            continue;
                        }
                        going = true;
                        if (live != true) { live = true; onLive(true); }
                    }
                    if (have < Frame) { going = false; dry = (long)now; mix.Reset(); continue; }
                    for (int i = 0, p = (int)(read % Reserve) * 2; i < f.Length; i++) { f[i] = ring[p]; if (++p == ring.Length) p = 0; }
                    string t = null;
                    lock (gate)
                    {
                        Interlocked.Add(ref read, Frame);
                        while (titles.Count > 0 && titles.Peek().Key <= read) t = titles.Dequeue().Value;
                        Monitor.PulseAll(gate);
                    }
                    if (t != null) Announce(t);
                    onFrame(mix.Finish(f));
                }
            }
            catch (Exception e) { log("radio, envoi : " + e.Message); }
            finally { timeEndPeriod(1); }
        }

        /// <summary>« StreamTitle='Artiste - Titre §123';adw_ad='true';… »</summary>
        void Announce(string s)
        {
            if (Regex.IsMatch(s, "adw_ad='?true", RegexOptions.IgnoreCase)) { onTitle("Publicité", ""); return; }
            var m = Regex.Match(s, "StreamTitle='(.*?)';(?=\\s*(\\w+=|$))", RegexOptions.Singleline);
            string t = m.Success ? Regex.Replace(m.Groups[1].Value, "\\s*§\\s*\\d*\\s*$", "").Trim() : "";
            int cut = t.IndexOf(" - ", StringComparison.Ordinal);
            if (cut > 0) onTitle(t.Substring(cut + 3).Trim(), t.Substring(0, cut).Trim()); else onTitle(t, "");
        }
    }

    /// <summary>Découpe le flux en trames MP3, les décode avec Windows (ACM) et sort du 48 kHz stéréo.</summary>
    sealed unsafe class Mp3 : IDisposable
    {
        [StructLayout(LayoutKind.Sequential, Pack = 1)]
        struct Mp3Format { public ushort Tag, Channels; public uint Rate, Bytes; public ushort Block, Bits, Extra, Id; public uint Flags; public ushort Size, Frames, Delay; }
        [StructLayout(LayoutKind.Sequential, Pack = 1)]
        struct PcmFormat { public ushort Tag, Channels; public uint Rate, Bytes; public ushort Block, Bits, Extra; }
        [StructLayout(LayoutKind.Sequential)]
        struct Header
        {
            public uint Size, Status; public IntPtr User;
            public byte* Src; public uint SrcLength, SrcUsed; public IntPtr SrcUser;
            public byte* Dst; public uint DstLength, DstUsed; public IntPtr DstUser;
            public fixed uint Reserved[20];
        }
        [DllImport("msacm32.dll")] static extern int acmStreamOpen(out IntPtr s, IntPtr driver, ref Mp3Format src, ref PcmFormat dst, IntPtr filter, IntPtr cb, IntPtr inst, uint flags);
        [DllImport("msacm32.dll")] static extern int acmStreamClose(IntPtr s, uint flags);
        [DllImport("msacm32.dll")] static extern int acmStreamPrepareHeader(IntPtr s, Header* h, uint flags);
        [DllImport("msacm32.dll")] static extern int acmStreamUnprepareHeader(IntPtr s, Header* h, uint flags);
        [DllImport("msacm32.dll")] static extern int acmStreamConvert(IntPtr s, Header* h, uint flags);

        const int SrcMax = 2048, DstMax = 1152 * 2 * 2 * 2;
        static readonly int[] V1 = { 0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320 };
        static readonly int[] V2 = { 0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160 };
        static readonly int[] Rates = { 44100, 48000, 32000 };

        readonly Action<float, float> store;
        readonly byte* mem;   // en-tête ACM, entrée, sortie
        readonly Header* head;
        byte[] rest = new byte[16384]; int have;
        IntPtr stream; int rate, channels; Resampler re;

        public Mp3(Action<float, float> store)
        {
            this.store = store;
            mem = (byte*)Marshal.AllocHGlobal(sizeof(Header) + SrcMax + DstMax);
            head = (Header*)mem;
        }
        public void Dispose() { Close(); Marshal.FreeHGlobal((IntPtr)mem); }

        static bool Read(byte[] b, int i, out int size, out int rate, out int channels, out int kbps)
        {
            size = rate = channels = kbps = 0;
            if (b[i] != 0xFF || (b[i + 1] & 0xE0) != 0xE0) return false;
            int v = (b[i + 1] >> 3) & 3, layer = (b[i + 1] >> 1) & 3, br = b[i + 2] >> 4, sr = (b[i + 2] >> 2) & 3;
            if (v == 1 || layer != 1 || br == 0 || br == 15 || sr == 3) return false;
            kbps = v == 3 ? V1[br] : V2[br];
            rate = Rates[sr] >> (v == 3 ? 0 : v == 2 ? 1 : 2);
            channels = b[i + 3] >> 6 == 3 ? 1 : 2;
            size = (v == 3 ? 144 : 72) * kbps * 1000 / rate + ((b[i + 2] >> 1) & 1);
            return true;
        }

        public void Feed(byte[] b, int n)
        {
            if (have + n > rest.Length) Array.Resize(ref rest, have + n + 4096);
            Buffer.BlockCopy(b, 0, rest, have, n); have += n;
            int i = 0;
            while (have - i >= 4)
            {
                if (!Read(rest, i, out int size, out int r, out int c, out int k)) { i++; continue; }
                if (have - i < size + 4) break;
                // Une vraie trame est suivie d'une autre du même format : sinon c'est un hasard dans les données.
                if (!Read(rest, i + size, out _, out int r2, out _, out _) || r2 != r) { i++; continue; }
                if (r != rate || c != channels) Open(r, c, k, size);
                Decode(i, size);
                i += size;
            }
            have -= i;
            Buffer.BlockCopy(rest, i, rest, 0, have);
        }

        void Open(int r, int c, int kbps, int size)
        {
            Close();
            var src = new Mp3Format { Tag = 0x55, Channels = (ushort)c, Rate = (uint)r, Bytes = (uint)(kbps * 125), Block = 1, Extra = 12, Id = 1, Flags = 0, Size = (ushort)size, Frames = 1 };
            var dst = new PcmFormat { Tag = 1, Channels = (ushort)c, Rate = (uint)r, Bytes = (uint)(r * c * 2), Block = (ushort)(c * 2), Bits = 16 };
            int e = acmStreamOpen(out stream, IntPtr.Zero, ref src, ref dst, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, 0);
            if (e != 0) { stream = IntPtr.Zero; throw new NotSupportedException("décodeur MP3 indisponible (" + e + ")"); }
            *head = new Header { Size = (uint)sizeof(Header), Src = mem + sizeof(Header), SrcLength = SrcMax, Dst = mem + sizeof(Header) + SrcMax, DstLength = DstMax };
            e = acmStreamPrepareHeader(stream, head, 0);
            if (e != 0) { acmStreamClose(stream, 0); stream = IntPtr.Zero; throw new NotSupportedException("décodeur MP3 indisponible (" + e + ")"); }
            rate = r; channels = c;
            re = new Resampler(r, store);
        }
        void Close()
        {
            if (stream == IntPtr.Zero) return;
            head->SrcLength = SrcMax; head->DstLength = DstMax;
            acmStreamUnprepareHeader(stream, head, 0);
            acmStreamClose(stream, 0);
            stream = IntPtr.Zero; rate = channels = 0;
        }

        void Decode(int at, int size)
        {
            Marshal.Copy(rest, at, (IntPtr)head->Src, size);
            head->SrcLength = (uint)size; head->SrcUsed = 0; head->DstUsed = 0;
            if (acmStreamConvert(stream, head, 4) != 0) return; // trame abîmée : on passe à la suivante
            short* s = (short*)head->Dst;
            int n = (int)head->DstUsed / 2 / channels;
            for (int i = 0; i < n; i++, s += channels) re.Push(s[0] / 32768f, s[channels - 1] / 32768f);
        }
    }

    /// <summary>Vers 48 kHz, par sinus cardinal fenêtré. À 48 kHz, le son passe tel quel.</summary>
    sealed class Resampler
    {
        const int Taps = 32, Phases = 256;
        readonly Action<float, float> store;
        readonly double step; double at;
        readonly float[,] table; readonly bool direct;
        readonly float[] l = new float[Taps * 2], r = new float[Taps * 2]; int w;

        public Resampler(int rate, Action<float, float> store)
        {
            this.store = store; step = rate / 48000.0; direct = rate == 48000;
            if (direct) return;
            double cut = Math.Min(1.0, 48000.0 / rate) * 0.95;
            table = new float[Phases + 1, Taps];
            for (int p = 0; p <= Phases; p++)
            {
                double sum = 0; var k = new double[Taps];
                for (int i = 0; i < Taps; i++)
                {
                    double x = i - (Taps / 2 - 1) - p / (double)Phases, u = (x + Taps / 2.0) / Taps;
                    double sinc = Math.Abs(x) < 1e-9 ? cut : Math.Sin(Math.PI * x * cut) / (Math.PI * x);
                    double win = u <= 0 || u >= 1 ? 0 : 0.42 - 0.5 * Math.Cos(2 * Math.PI * u) + 0.08 * Math.Cos(4 * Math.PI * u);
                    sum += k[i] = sinc * win;
                }
                for (int i = 0; i < Taps; i++) table[p, i] = (float)(k[i] / sum);
            }
        }

        public void Push(float a, float b)
        {
            if (direct) { store(a, b); return; }
            // Écrit en double : la fenêtre des derniers échantillons est toujours d'un seul tenant.
            l[w] = l[w + Taps] = a; r[w] = r[w + Taps] = b;
            w = (w + 1) % Taps;
            for (; at < 1; at += step)
            {
                double p = at * Phases; int i = (int)p; float f = (float)(p - i), x = 0, y = 0;
                for (int k = 0; k < Taps; k++) { float c = table[i, k] + (table[i + 1, k] - table[i, k]) * f; x += l[w + k] * c; y += r[w + k] * c; }
                store(x, y);
            }
            at -= 1;
        }
    }
}
