// BRANTSY demo engine: frame-exact scroll scrubbing of an MP4 film.
// Decodes every frame once in a worker (MP4Box + WebCodecs), keeps JPEG blobs,
// turns them into ImageBitmaps on demand (LRU) and draws with neighbour blending.
(function () {
  const WORKER = `
  importScripts('https://cdn.jsdelivr.net/npm/mp4box@0.5.2/dist/mp4box.all.min.js');
  self.onmessage = async (e) => {
    const { url, w, h, q } = e.data;
    try {
      const buf = await (await fetch(url)).arrayBuffer();
      buf.fileStart = 0;
      const mp4 = MP4Box.createFile();
      const oc = new OffscreenCanvas(w, h), ctx = oc.getContext('2d');
      let fps = 25, chain = Promise.resolve();
      const decoder = new VideoDecoder({
        output: (frame) => {
          const i = Math.round(frame.timestamp / 1e6 * fps);
          chain = chain.then(async () => {
            ctx.drawImage(frame, 0, 0, w, h); frame.close();
            const blob = await oc.convertToBlob({ type: 'image/jpeg', quality: q });
            postMessage({ i, blob });
          });
        },
        error: (err) => postMessage({ error: String(err) })
      });
      mp4.onReady = (info) => {
        const track = info.videoTracks[0];
        const trak = mp4.getTrackById(track.id);
        let desc;
        for (const entry of trak.mdia.minf.stbl.stsd.entries) {
          const box = entry.avcC || entry.hvcC || entry.vpcC || entry.av1C;
          if (box) { const ds = new DataStream(undefined, 0, DataStream.BIG_ENDIAN); box.write(ds); desc = new Uint8Array(ds.buffer, 8); }
        }
        fps = track.nb_samples / (track.duration / track.timescale);
        postMessage({ meta: true, n: track.nb_samples, fps });
        decoder.configure({ codec: track.codec, codedWidth: track.video.width, codedHeight: track.video.height, description: desc });
        mp4.setExtractionOptions(track.id, null, { nbSamples: 1e6 });
        mp4.start();
      };
      mp4.onSamples = (id, user, samples) => {
        for (const s of samples) {
          decoder.decode(new EncodedVideoChunk({ type: s.is_sync ? 'key' : 'delta', timestamp: 1e6 * s.cts / s.timescale, duration: 1e6 * s.duration / s.timescale, data: s.data }));
        }
        decoder.flush().then(() => chain).then(() => postMessage({ done: true }));
      };
      mp4.appendBuffer(buf); mp4.flush();
    } catch (err) { postMessage({ error: String(err) }); }
  };`;

  class Film {
    // opts: {w, h, quality, onFirst, onProgress}
    constructor(url, opts = {}) {
      this.w = opts.w || 1280; this.h = opts.h || 720;
      this.frames = []; this.n = 0; this.fps = 25; this.ready = false; this.done = false;
      this.bm = new Map(); this.pending = new Set(); this.LRU = opts.lru || 36;
      this.cur = 0; this.dir = 1; this.onFirst = opts.onFirst; this.onProgress = opts.onProgress;
      this.supported = typeof VideoDecoder !== 'undefined' && typeof OffscreenCanvas !== 'undefined';
      if (!this.supported) return;
      const wk = new Worker(URL.createObjectURL(new Blob([WORKER], { type: 'text/javascript' })));
      wk.onmessage = (e) => {
        const d = e.data;
        if (d.meta) { this.n = d.n; this.fps = d.fps; return; }
        if (d.done) { this.done = true; return; }
        if (d.error) { console.warn('film', d.error); return; }
        this.frames[d.i] = d.blob;
        if (!this.ready) { this.ready = true; this.onFirst && this.onFirst(); }
        this.onProgress && this.onProgress(this.frames.filter(Boolean).length / (this.n || 1));
      };
      wk.postMessage({ url, w: this.w, h: this.h, q: opts.quality || 0.86 });
    }
    nearest(i) {
      if (this.frames[i]) return i;
      for (let k = 1; k < this.frames.length + 2; k++) {
        if (this.frames[i - k]) return i - k;
        if (this.frames[i + k]) return i + k;
      }
      return -1;
    }
    want(i) {
      if (i < 0 || this.bm.has(i) || this.pending.has(i) || !this.frames[i]) return;
      this.pending.add(i);
      createImageBitmap(this.frames[i]).then((b) => {
        this.pending.delete(i); this.bm.set(i, b);
        if (this.bm.size > this.LRU) {
          let far = -1, fd = -1;
          for (const k of this.bm.keys()) { const d = Math.abs(k - this.cur); if (d > fd) { fd = d; far = k; } }
          const fb = this.bm.get(far); this.bm.delete(far); fb && fb.close();
        }
      });
    }
    // returns {b0, b1, a} for film time t (seconds), or null
    get(t) {
      if (!this.ready) return null;
      const max = (this.n || this.frames.length) - 1;
      const x = Math.min(max, Math.max(0, t * this.fps));
      const i0 = Math.floor(x), a = x - i0;
      this.dir = i0 >= this.cur ? 1 : -1; this.cur = i0;
      for (let k = -2; k <= 6; k++) this.want(i0 + k * this.dir);
      const j0 = this.bm.has(i0) ? i0 : this.nearestBm(i0);
      const j1 = this.bm.has(i0 + 1) ? i0 + 1 : j0;
      if (j0 < 0) return null;
      return { b0: this.bm.get(j0), b1: this.bm.get(j1), a: j1 === j0 ? 0 : a, key: j0 + ':' + (a * 20 | 0) };
    }
    nearestBm(i) {
      let best = -1, bd = 1e9;
      for (const k of this.bm.keys()) { const d = Math.abs(k - i); if (d < bd) { bd = d; best = k; } }
      if (best < 0) this.want(this.nearest(i));
      return best;
    }
    // draw onto a 2D canvas (cover-fit to canvas size); returns true when drawn
    draw(ctx, t, fx = 0.5, fy = 0.5) {
      const f = this.get(t); if (!f) return false;
      if (f.key === this._last) return true; this._last = f.key;
      const cw = ctx.canvas.width, ch = ctx.canvas.height, sc = Math.max(cw / this.w, ch / this.h);
      const dw = this.w * sc, dh = this.h * sc, dx = (cw - dw) * fx, dy = (ch - dh) * fy;
      ctx.globalAlpha = 1; ctx.drawImage(f.b0, dx, dy, dw, dh);
      if (f.a > 0.02) { ctx.globalAlpha = f.a; ctx.drawImage(f.b1, dx, dy, dw, dh); ctx.globalAlpha = 1; }
      return true;
    }
  }
  window.BrantsyFilm = Film;
  window.BX = {
    clamp: (v, a = 0, b = 1) => Math.min(b, Math.max(a, v)),
    lin: (t, a, b) => Math.min(1, Math.max(0, (t - a) / (b - a))),
    mix: (a, b, t) => a + (b - a) * t,
    eo: (x) => 1 - Math.pow(1 - x, 3), ei: (x) => x * x * x,
    eio: (x) => x < .5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2,
    smooth: (x) => x * x * (3 - 2 * x),
    knots: (K, t) => { if (t <= K[0][0]) return K[0][1]; for (let i = 0; i < K.length - 1; i++) { const [a, va] = K[i], [b, vb] = K[i + 1]; if (t <= b) return va + (vb - va) * (t - a) / (b - a); } return K[K.length - 1][1]; },
    show: (el, op, tf, blur) => { el.style.opacity = op; el.style.visibility = op < .01 ? 'hidden' : 'visible'; if (tf != null) el.style.transform = tf; el.style.filter = blur > .05 ? 'blur(' + blur.toFixed(2) + 'px)' : 'none'; },
    proxy: (u, w) => 'https://images.higgs.ai/?default=1&output=webp&url=' + encodeURIComponent(u) + '&w=' + w + '&q=85'
  };
})();
