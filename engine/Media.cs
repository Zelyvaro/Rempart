// Lecture en cours et télécommande de l'appli diffusée, par les sessions média de Windows (Spotify, navigateurs, VLC…).
// Seule la session de l'appli choisie est lue et pilotée : jamais celle d'une autre.
using System;
using System.Collections.Concurrent;
using System.IO;
using System.Linq;
using System.Threading;
using Windows.Media.Control;

namespace Rempart.Audio
{
    using Session = GlobalSystemMediaTransportControlsSession;
    using Status = GlobalSystemMediaTransportControlsSessionPlaybackStatus;

    sealed class Media
    {
        readonly BlockingCollection<string> orders = new BlockingCollection<string>();
        readonly Action<object> send; readonly Action<string> log;
        GlobalSystemMediaTransportControlsSessionManager manager;
        volatile string key;
        string last, title; ulong cover; int look;

        public Media(Action<object> send, Action<string> log)
        {
            this.send = send; this.log = log;
            var t = new Thread(Run) { IsBackground = true, Name = "media" };
            t.SetApartmentState(ApartmentState.MTA);
            t.Start();
        }

        public void Follow(string k) { key = k; orders.Add(""); }
        public void Order(string a) => orders.Add(a);

        void Run()
        {
            string seen = null;
            while (true)
            {
                orders.TryTake(out string a, 1000);
                string k = key;
                try
                {
                    if (k != seen) { seen = k; last = null; title = null; cover = 0; }
                    if (k == null) continue;
                    if (manager == null) manager = GlobalSystemMediaTransportControlsSessionManager.RequestAsync().AsTask().Result;
                    if (!string.IsNullOrEmpty(a))
                    {
                        bool ok = false;
                        var s = Find(k);
                        try { ok = s != null && Do(s, a); } catch (Exception e) { log("lecteur : " + e.Message); }
                        send(new { t = "mediaDone", key = k, a, ok });
                        Thread.Sleep(200);
                    }
                    Read(k);
                }
                catch (Exception e) { log("lecteur : " + e.Message); manager = null; Thread.Sleep(2000); }
            }
        }

        static bool Do(Session s, string a)
        {
            switch (a)
            {
                case "next": return s.TrySkipNextAsync().AsTask().Result;
                case "prev": return s.TrySkipPreviousAsync().AsTask().Result;
                case "toggle":
                    // Pause et lecture séparées : plus sûr que la bascule, que certaines applis ignorent.
                    return s.GetPlaybackInfo()?.PlaybackStatus == Status.Playing ? s.TryPauseAsync().AsTask().Result : s.TryPlayAsync().AsTask().Result;
                default: return false;
            }
        }

        Session Find(string k) => manager.GetSessions().Where(s => Owns(s.SourceAppUserModelId, k))
            .OrderByDescending(s => s.GetPlaybackInfo()?.PlaybackStatus == Status.Playing).FirstOrDefault();

        public static bool Owns(string id, string k)
        {
            id = (id ?? "").ToLowerInvariant();
            if (id == "") return false;
            if (id.EndsWith(".exe")) return Path.GetFileName(id) == k;
            string name = k.EndsWith(".exe") ? k.Substring(0, k.Length - 4) : k;
            if (name == "firefox" && id.Contains("308046b0af4a39cb")) return true;
            if (name == "microsoft.media.player") return id.Contains("zunemusic");
            return id.Split('!', '.', '_', '\\').Contains(name) || id.Contains(name) && name.Length > 5;
        }

        void Read(string k)
        {
            var s = Find(k);
            string now = "", artist = ""; bool playing = false;
            Windows.Storage.Streams.IRandomAccessStreamReference thumb = null;
            if (s != null)
            {
                var t = s.TryGetMediaPropertiesAsync().AsTask();
                if (t.Wait(1500) && t.Result != null)
                {
                    now = t.Result.Title ?? "";
                    artist = string.IsNullOrEmpty(t.Result.Artist) ? t.Result.AlbumArtist ?? "" : t.Result.Artist;
                    thumb = t.Result.Thumbnail;
                }
                playing = s.GetPlaybackInfo()?.PlaybackStatus == Status.Playing;
            }
            if (now != title) { title = now; look = 4; }
            string line = (s != null) + "\n" + now + "\n" + artist + "\n" + playing;
            if (line != last) { last = line; send(new { t = "media", key = k, has = s != null, title = now, artist, playing }); }
            // Windows donne souvent la pochette un peu après le titre : on la relit quelques secondes.
            if (look > 0 && s != null) { look--; Cover(k, now, thumb); }
        }

        void Cover(string k, string of, Windows.Storage.Streams.IRandomAccessStreamReference thumb)
        {
            byte[] b = null;
            if (thumb != null)
            {
                var t = thumb.OpenReadAsync().AsTask();
                if (t.Wait(1500))
                    using (var st = t.Result.AsStreamForRead())
                    using (var ms = new MemoryStream()) { st.CopyTo(ms); if (ms.Length > 0 && ms.Length < 2000000) b = ms.ToArray(); }
            }
            ulong h = 14695981039346656037;
            foreach (var x in System.Text.Encoding.UTF8.GetBytes(of)) h = (h ^ x) * 1099511628211;
            if (b != null) foreach (var x in b) h = (h ^ x) * 1099511628211;
            if (h == cover) return;
            cover = h;
            send(new { t = "cover", key = k, title = of, data = b == null ? null : Convert.ToBase64String(b) });
        }
    }
}
