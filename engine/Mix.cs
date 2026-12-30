// Dernière étape commune à toutes les sources : volume, limiteur, conversion en 16 bits.
using System;

namespace Rempart.Audio
{
    sealed unsafe class Mix
    {
        readonly Func<float, float> gain; // reçoit la crête brute de la trame, renvoie le volume à appliquer
        float applied, limit = 1f;

        public Mix(Func<float, float> gain) { this.gain = gain; }
        /// <summary>Après une coupure : le son revient en fondu.</summary>
        public void Reset() { applied = 0f; }

        /// <summary>Volume sans clic (rampe sur la trame) puis limiteur : jamais de saturation, même volume poussé.</summary>
        public byte[] Finish(float[] s)
        {
            float raw = 0;
            for (int i = 0; i < s.Length; i++) raw = Math.Max(raw, Math.Abs(s[i]));
            float target = gain(raw), g = applied, step;
            if (target > 0 && g > target * 4f) g = target; // le volume Windows a remonté d'un coup : on suit sans rampe
            step = (target - g) / (s.Length / 2);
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
