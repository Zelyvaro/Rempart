// Capture du son d'un seul processus et de ses enfants (« process loopback », Windows 10 20348 et plus récent).
// Sortie : trames de 20 ms, 48 kHz, stéréo, 16 bits, volume et limiteur appliqués.
using System;
using System.Runtime.InteropServices;
using System.Threading;

namespace Rempart.Audio
{
    sealed unsafe class Capture : IDisposable
    {
        public const int Rate = 48000, Frame = 960;
        const string Device = "VAD\\Process_Loopback";
        const uint LOOPBACK = 0x00020000, EVENT = 0x00040000, AUTOCONVERT = 0x80000000, SRC_QUALITY = 0x08000000;
        const uint BUFFERFLAGS_SILENT = 2;

        readonly Action<byte[]> onFrame;
        readonly Action<string> onError;
        readonly Func<float, float> gain; // reçoit la crête brute de la trame, renvoie le volume à appliquer
        readonly AutoResetEvent ready = new AutoResetEvent(false);
        readonly ManualResetEvent quit = new ManualResetEvent(false);
        readonly Thread thread;
        readonly uint pid, mask;
        readonly int channels;
        readonly float[] left, right;
        float applied, limit = 1f;
        bool started;

        /// <param name="channels">Canaux de la sortie de l'appli : au-delà de la stéréo, on mixe nous-mêmes (Windows perdrait 14 dB en 7.1).</param>
        public Capture(uint pid, int channels, uint mask, Func<float, float> gain, Action<byte[]> onFrame, Action<string> onError)
        {
            if (channels < 2 || channels > 8) { channels = 2; mask = 3; }
            this.channels = channels; this.mask = mask;
            left = new float[channels]; right = new float[channels];
            for (int bit = 0, c = 0; bit < 18 && c < channels; bit++)
            {
                if ((mask & (1u << bit)) == 0) continue;
                switch (bit)
                {
                    case 0: left[c] = 1f; break;
                    case 1: right[c] = 1f; break;
                    case 4: case 9: left[c] = 0.707f; break;
                    case 5: case 10: right[c] = 0.707f; break;
                    case 2: left[c] = right[c] = 0.707f; break;
                    default: left[c] = right[c] = 0.5f; break;
                }
                c++;
            }
            this.pid = pid; this.gain = gain; this.onFrame = onFrame; this.onError = onError;
            thread = new Thread(Run) { IsBackground = true, Priority = ThreadPriority.Highest, Name = "capture" };
            thread.SetApartmentState(ApartmentState.MTA);
            thread.Start();
        }

        public void Dispose()
        {
            quit.Set();
            if (Thread.CurrentThread != thread) thread.Join(1500);
        }

        sealed class Handler : IActivateAudioInterfaceCompletionHandler, IAgileObject
        {
            public readonly ManualResetEvent Done = new ManualResetEvent(false);
            public int Hr = -1; public object Client;
            public void ActivateCompleted(IActivateAudioInterfaceAsyncOperation op)
            {
                try { op.GetActivateResult(out Hr, out Client); } catch (Exception e) { Hr = e.HResult; }
                Done.Set();
            }
        }

        [StructLayout(LayoutKind.Sequential)] struct ActivationParams { public int Type; public uint Pid; public int Mode; }
        [StructLayout(LayoutKind.Sequential)] struct PropBlob { public ushort vt, r1, r2, r3; public int cb; public IntPtr data; }
        [StructLayout(LayoutKind.Sequential, Pack = 1)] struct WaveFormat { public ushort Tag, Channels; public uint Rate, Bytes; public ushort Block, Bits, Extra, Valid; public uint Mask; public Guid Sub; }
        static readonly Guid IeeeFloat = new Guid("00000003-0000-0010-8000-00aa00389b71");

        [DllImport("avrt.dll", CharSet = CharSet.Unicode, EntryPoint = "AvSetMmThreadCharacteristicsW")] static extern IntPtr AvSetMmThreadCharacteristics(string name, ref int index);
        static void Check(int hr, string what) { if (hr < 0) throw new COMException(what, hr); }

        IAudioClient Open()
        {
            var p = new ActivationParams { Type = 1, Pid = pid, Mode = 0 }; // capture par processus, arbre inclus
            var pv = new PropBlob { vt = 65, cb = sizeof(ActivationParams), data = (IntPtr)(&p) }; // VT_BLOB
            var h = new Handler();
            CA.ActivateAudioInterfaceAsync(Device, ref CA.IID_IAudioClient, (IntPtr)(&pv), h, out var op);
            if (!h.Done.WaitOne(5000)) throw new TimeoutException("activation");
            GC.KeepAlive(op);
            Check(h.Hr, "activation");
            var client = (IAudioClient)h.Client;
            var f = new WaveFormat { Tag = 0xFFFE, Channels = (ushort)channels, Rate = Rate, Bits = 32, Block = (ushort)(channels * 4), Bytes = (uint)(Rate * channels * 4), Extra = 22, Valid = 32, Mask = mask, Sub = IeeeFloat };
            Check(client.Initialize(0, LOOPBACK | EVENT | AUTOCONVERT | SRC_QUALITY, 200000, 0, (IntPtr)(&f), IntPtr.Zero), "initialisation");
            Check(client.SetEventHandle(ready.SafeWaitHandle.DangerousGetHandle()), "événement");
            return client;
        }

        void Run()
        {
            IAudioClient client = null;
            try
            {
                client = Open();
                Check(client.GetService(ref CA.IID_IAudioCaptureClient, out object o), "service");
                var cap = (IAudioCaptureClient)o;
                Check(client.Start(), "démarrage");
                var buf = new float[Frame * 2];
                int fill = 0;
                applied = 0f;
                int task = 0; AvSetMmThreadCharacteristics("Pro Audio", ref task);
                var waits = new WaitHandle[] { quit, ready };
                while (WaitHandle.WaitAny(waits, 1000) != 0)
                {
                    while (true)
                    {
                        Check(cap.GetNextPacketSize(out uint next), "lecture");
                        if (next == 0) break;
                        Check(cap.GetBuffer(out IntPtr data, out uint frames, out uint flags, out _, out _), "lecture");
                        bool silent = (flags & BUFFERFLAGS_SILENT) != 0 || data == IntPtr.Zero;
                        float* src = (float*)data;
                        for (uint i = 0; i < frames; i++, src += channels)
                        {
                            float l = 0, r = 0;
                            if (!silent) for (int c = 0; c < channels; c++) { l += src[c] * left[c]; r += src[c] * right[c]; }
                            buf[fill++] = l; buf[fill++] = r;
                            if (fill == buf.Length) { onFrame(Finish(buf)); fill = 0; }
                        }
                        cap.ReleaseBuffer(frames);
                    }
                    started = true;
                }
            }
            catch (Exception e) { if (!quit.WaitOne(0)) onError((started ? "coupure : " : "ouverture : ") + e.Message + " 0x" + e.HResult.ToString("X8")); }
            finally
            {
                try { client?.Stop(); } catch { }
                if (client != null) Marshal.ReleaseComObject(client);
            }
        }

        /// <summary>Volume sans clic (rampe sur la trame) puis limiteur : jamais de saturation, même volume poussé.</summary>
        byte[] Finish(float[] s)
        {
            float raw = 0;
            for (int i = 0; i < s.Length; i++) raw = Math.Max(raw, Math.Abs(s[i]));
            float target = gain(raw), g = applied, step;
            if (target > 0 && g > target * 4f) g = target; // le volume Windows a remonté d'un coup : on suit sans rampe
            step = (target - g) / Frame;
            float peak = 0;
            for (int i = 0; i < s.Length; i += 2)
            {
                g += step;
                s[i] *= g; s[i + 1] *= g;
                peak = Math.Max(peak, Math.Max(Math.Abs(s[i]), Math.Abs(s[i + 1])));
            }
            applied = target;
            float want = peak > 0.97f ? 0.97f / peak : 1f;
            float to = want < limit ? want : limit + (want - limit) * 0.08f;
            float from = want < limit ? want : limit;
            limit = to;
            var pcm = new byte[s.Length * 2];
            fixed (byte* bp = pcm)
            {
                short* d = (short*)bp;
                for (int i = 0; i < s.Length; i++)
                {
                    float k = from + (to - from) * (i / (float)s.Length);
                    float v = s[i] * k * 32767f;
                    d[i] = v > 32767f ? short.MaxValue : v < -32768f ? short.MinValue : (short)Math.Round(v);
                }
            }
            return pcm;
        }
    }
}
