// Moteur « son d'une appli » de Rempart (Convive). Entrée : une commande JSON par ligne. Sortie : trames binaires
// [type 1 octet][longueur 4 octets LE][contenu] ; type 1 = JSON, type 2 = son (20 ms, 48 kHz, stéréo, 16 bits).
// Il s'arrête quand Rempart ferme son entrée, et remet toujours le volume Windows des applis.
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

namespace Rempart.Audio
{
    static class Program
    {
        const float Whisper = 0.0001f; // −80 dB : inaudible sur le PC, mais toujours présent dans la capture

        static readonly Stream output = Console.OpenStandardOutput();
        static readonly JavaScriptSerializer json = new JavaScriptSerializer { MaxJsonLength = 16 << 20 };
        static readonly object gate = new object();
        static readonly Queue<Dictionary<string, object>> commands = new Queue<Dictionary<string, object>>();
        static readonly AutoResetEvent wake = new AutoResetEvent(false);
        static volatile bool ended;

        static Apps apps;
        static Media media;
        static bool watch, hear = true, dimmed, muted;
        static string key, lastList = "", state = "none";
        static uint root;
        static int channels; static uint mask;
        static Capture capture;
        static Radio radio;
        static List<Sess> mine = new List<Sess>();
        static readonly HashSet<string> icons = new HashSet<string>();
        static readonly Dictionary<string, float> owed = new Dictionary<string, float>(); // volumes Windows à rendre

        // Lus par le fil de capture
        static volatile float volume = 0.6f, session = 1f;
        static volatile bool paused, hold, failed;

        static void Write(byte type, byte[] data)
        {
            var head = new byte[5];
            head[0] = type;
            BitConverter.GetBytes(data.Length).CopyTo(head, 1);
            lock (output)
            {
                try { output.Write(head, 0, 5); output.Write(data, 0, data.Length); output.Flush(); }
                catch { ended = true; wake.Set(); }
            }
        }
        static void Send(object o) => Write(1, Encoding.UTF8.GetBytes(json.Serialize(o)));
        static void Log(string m) => Send(new { t = "log", m });
        static void State(string s) { if (s == state) return; state = s; Send(new { t = "source", key, state = s, muted }); }
        static void Owe() => Send(new { t = "owed", list = owed.ToDictionary(p => p.Key, p => p.Value) });

        [MTAThread]
        static void Main()
        {
            try { System.Diagnostics.Process.GetCurrentProcess().PriorityClass = System.Diagnostics.ProcessPriorityClass.AboveNormal; } catch { }
            new Thread(Read) { IsBackground = true }.Start();
            apps = new Apps();
            media = new Media(Send, Log);
            Send(new { t = "ready" });
            int next = 0;
            while (!ended)
            {
                wake.WaitOne(capture != null ? 100 : 1000);
                while (true)
                {
                    Dictionary<string, object> c;
                    lock (gate) { if (commands.Count == 0) break; c = commands.Dequeue(); }
                    try { Run(c); next = Environment.TickCount; } catch (Exception e) { Log("commande : " + e.Message); }
                }
                if (ended) break;
                try
                {
                    if (capture != null) ReadVolume();
                    if (Environment.TickCount - next >= 0) { next = Environment.TickCount + 1000; Tick(); }
                }
                catch (Exception e) { Log("suivi : " + e.Message); }
            }
            Stop();
        }

        static void Read()
        {
            try
            {
                using (var r = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false)))
                    for (string l; (l = r.ReadLine()) != null;)
                    {
                        if (l.Length == 0) continue;
                        var c = json.Deserialize<Dictionary<string, object>>(l);
                        lock (gate) commands.Enqueue(c);
                        wake.Set();
                    }
            }
            catch { }
            ended = true; wake.Set();
        }

        static bool On(Dictionary<string, object> c) => c.TryGetValue("on", out var v) && Convert.ToBoolean(v);
        static void Level(Dictionary<string, object> c) { if (c.TryGetValue("v", out var v)) volume = Math.Max(0f, Math.Min(2f, Convert.ToSingle(v))); }
        static void Run(Dictionary<string, object> c)
        {
            switch ((string)c["c"])
            {
                case "watch": watch = On(c); lastList = ""; icons.Clear(); break;
                case "start": Stop(); Level(c); key = (string)c["key"]; state = ""; media.Follow(key); break;
                case "radio": Stop(); Level(c); key = (string)c["key"]; state = ""; media.Follow(null); Tune(key, (string)c["url"]); break;
                case "stop": Stop(); key = null; state = "none"; media.Follow(null); break;
                case "volume": Level(c); break;
                case "media": if (key != null && radio == null) media.Order((string)c["a"]); break;
                case "pause": paused = On(c); break;
                case "hear": hear = On(c); if (capture != null) Dim(!hear); break;
                case "owed": foreach (var p in (Dictionary<string, object>)c["list"]) owed[p.Key] = Convert.ToSingle(p.Value); break;
            }
        }

        /* ───────── Suivi de l'appli choisie ───────── */
        static void Tick()
        {
            if (failed) { failed = false; Stop(); state = ""; }
            if (watch) SendList();
            if (key != null && radio == null) Follow();
            if (owed.Count > 0) Repay();
        }

        static void Follow()
        {
            var all = Apps.Snapshot();
            if (capture != null && !(all.TryGetValue(root, out var p) && p.Exe == key)) { Stop(); State("closed"); }
            if (capture != null && Apps.ContainsDiscord(all, root)) { Stop(); State("echo"); return; }
            if (capture == null)
            {
                var row = apps.List().FirstOrDefault(r => r.Key == key);
                if (row == null) { State("closed"); return; }
                root = row.Pid;
            }
            mine = apps.SessionsOf(all, root);
            int ch = 2; uint m = 3;
            if (mine.Count > 0) { var best = mine.OrderByDescending(s => s.State == 1).ThenByDescending(s => s.Channels).First(); ch = best.Channels; m = best.Mask; }
            else apps.DefaultFormat(out ch, out m);
            if (capture == null || ch != channels || m != mask)
            {
                capture?.Dispose();
                channels = ch; mask = m; session = 1f;
                capture = new Capture(root, ch, m, Gain, Frame, e => { Log(e); failed = true; wake.Set(); });
            }
            if (!hear) Dim(true);
            ReadVolume();
            bool was = muted;
            muted = mine.Count > 0 && mine.All(s => s.Vol != null && s.Vol.GetMute(out bool x) == 0 && x);
            if (was != muted) state = "";
            State("live");
        }

        static void Tune(string k, string url)
        {
            session = 1f;
            radio = new Radio(url, Gain, Frame,
                (title, artist) => Send(new { t = "media", key = k, has = true, title, artist, playing = true }),
                live => Send(new { t = "source", key = k, state = live ? "live" : "closed", muted = false }), Log);
        }

        static void Stop()
        {
            var c = capture; capture = null;
            c?.Dispose();
            radio?.Dispose(); radio = null;
            if (dimmed) Dim(false);
            mine.Clear(); muted = false;
        }

        /* ───────── Volume ───────── */

        /// <summary>Volume Windows de l'appli : l'envoi le compense, il ne dépend que du réglage de Rempart.</summary>
        static void ReadVolume()
        {
            if (hold) return;
            float v = 0;
            foreach (var s in mine) if (s.Vol != null && s.Vol.GetMasterVolume(out float x) == 0) v = Math.Max(v, x);
            session = mine.Count == 0 ? 1f : v;
        }

        /// <summary>Appelé à chaque trame. Si le son capté dépasse ce que permet le volume lu, ce volume vient de changer : pas de compensation.</summary>
        static float Gain(float peak)
        {
            if (paused || hold) return 0f;
            float v = session;
            if (v < Whisper * 0.5f || peak > v * 4f) { v = 1f; if (session < 1f) wake.Set(); }
            return volume / v;
        }

        /// <summary>Rend l'appli inaudible sur ce PC (ou l'inverse) sans toucher à l'envoi : court silence pendant la bascule.</summary>
        static void Dim(bool on)
        {
            var todo = new List<Action>();
            var all = Apps.Snapshot();
            bool changed = false;
            foreach (var s in mine)
            {
                if (s.Vol == null || !all.TryGetValue(s.Pid, out var p) || s.Vol.GetMasterVolume(out float v) != 0) continue;
                var vol = s.Vol;
                if (on && v > Whisper * 1.5f)
                {
                    if (!owed.ContainsKey(p.Exe)) { owed[p.Exe] = v; changed = true; }
                    todo.Add(() => vol.SetMasterVolume(Whisper, ref CA.Ctx));
                }
                else if (!on && v <= Whisper * 1.5f && owed.TryGetValue(p.Exe, out float old)) todo.Add(() => vol.SetMasterVolume(old, ref CA.Ctx));
            }
            dimmed = on;
            if (changed) Owe(); // noté avant de baisser : même un plantage laisse une trace
            if (todo.Count > 0)
            {
                hold = true;
                if (capture != null) Thread.Sleep(50);
                foreach (var a in todo) a();
                if (capture != null) Thread.Sleep(80);
                hold = false;
                if (capture != null) ReadVolume();
            }
            if (!on) Repay();
        }

        /// <summary>Remet le volume des applis rendues inaudibles, y compris celles rouvertes plus tard.</summary>
        static void Repay()
        {
            if (owed.Count == 0) return;
            var all = Apps.Snapshot();
            var held = dimmed ? new HashSet<uint>(mine.Select(s => s.Pid)) : new HashSet<uint>();
            var done = new HashSet<string>();
            foreach (var s in apps.Sessions())
            {
                if (s.Vol == null || held.Contains(s.Pid) || !all.TryGetValue(s.Pid, out var p) || !owed.TryGetValue(p.Exe, out float old)) continue;
                if (s.Vol.GetMasterVolume(out float v) == 0 && v <= Whisper * 1.5f) s.Vol.SetMasterVolume(old, ref CA.Ctx);
                done.Add(p.Exe);
            }
            if (dimmed) foreach (var s in mine) if (all.TryGetValue(s.Pid, out var p)) done.Remove(p.Exe);
            if (done.Count == 0) return;
            foreach (var k in done) owed.Remove(k);
            Owe();
        }

        /* ───────── Son ───────── */
        static int quiet, count; static float top;
        static void Frame(byte[] pcm)
        {
            int peak = 0;
            for (int i = 0; i < pcm.Length; i += 2) peak = Math.Max(peak, Math.Abs((int)(short)(pcm[i] | pcm[i + 1] << 8)));
            quiet = peak <= 2 ? quiet + 1 : 0;
            if (quiet <= 10) Write(2, pcm); // silence prolongé : plus rien n'est envoyé
            top = Math.Max(top, peak / 32767f);
            if (++count >= 5) { if (quiet <= 15) Send(new { t = "level", v = Math.Round(top, 3) }); count = 0; top = 0; }
        }

        /* ───────── Liste ───────── */
        static void SendList()
        {
            var rows = apps.List();
            var list = rows.Select(r => new { key = r.Key, name = apps.Name(r), sound = r.Sound, playing = r.Playing }).OrderBy(r => r.name, StringComparer.CurrentCultureIgnoreCase).ToList();
            string s = json.Serialize(list);
            if (s != lastList) { lastList = s; Send(new { t = "apps", list }); }
            foreach (var r in rows) if (icons.Add(r.Key)) { var png = apps.Icon(r.Key); if (png != null) Send(new { t = "icon", key = r.Key, png }); }
        }
    }
}
