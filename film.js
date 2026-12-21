// BRANTSY demo engine: frame-exact scroll scrubbing of an MP4 film.
// The film is decoded once in a worker (MP4Box + WebCodecs).
// On a computer every frame is kept as a ready-to-draw ImageBitmap, so scrubbing never waits on a decode.
// On phones (less memory) frames are kept as JPEG blobs and turned into bitmaps around the playhead (LRU).
(function () {
  const WORKER = `
  importScripts('https://cdn.jsdelivr.net/npm/mp4box@0.5.2/dist/mp4box.all.min.js');
  self.onmessage = async (e) => {
    const { url, w, h, q, mode, budget } = e.data;
    try {
      const buf = await (await fetch(url)).arrayBuffer();
      buf.fileStart = 0;
      const mp4 = MP4Box.createFile();
      let W = w, H = h, oc, ctx, k = 0, chain = Promise.resolve();
      const decoder = new VideoDecoder({
        output: (frame) => {
          const i = k++;
          if (mode === 'bitmap') {
            // ready-to-draw bitmap, no JPEG round trip
            ctx.drawImage(frame, 0, 0, W, H); frame.close();
            const bm = oc.transferToImageBitmap();
            postMessage({ i, bm }, [bm]);
            return;
          }
          chain = chain.then(async () => {
            ctx.drawImage(frame, 0, 0, W, H); frame.close();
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
        const n = track.nb_samples, fps = n / (track.duration / track.timescale);
        if (mode === 'bitmap') {
          // keep the whole film in memory, scaled down only if it would not fit the budget
          const nw = track.video.width, nh = track.video.height;
          const s = Math.min(1, w / nw, Math.sqrt(budget / (n * nw * nh * 4)));
          W = Math.max(2, Math.round(nw * s)); H = Math.max(2, Math.round(nh * s));
        }
        oc = new OffscreenCanvas(W, H); ctx = oc.getContext('2d');
        postMessage({ meta: true, n, fps, w: W, h: H });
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

  const DESK = matchMedia('(pointer:fine)').matches && Math.min(screen.width, screen.height) >= 700 && (navigator.deviceMemory || 8) >= 4;

  class Film {
    // opts: {w, h, quality, lru, warm, maxPending, budgetMB, onFirst, onProgress}
    constructor(url, opts = {}) {
      this.w = opts.w || 1280; this.h = opts.h || 720;
      this.mode = opts.mode || (DESK ? 'bitmap' : 'jpeg');
      this.frames = []; this.n = 0; this.fps = 25; this.ready = false; this.done = false;
      this.bm = new Map(); this.pending = new Set(); this.LRU = opts.lru || 36;
      this.MAXP = opts.maxPending || 4; this.warm = Math.min(opts.warm || 0, this.LRU - 4); this.vel = 0;
      this.cur = 0; this.dir = 1; this.onFirst = opts.onFirst; this.onProgress = opts.onProgress; this.count = 0;
      this.supported = typeof VideoDecoder !== 'undefined' && typeof OffscreenCanvas !== 'undefined';
      if (!this.supported) return;
      const wk = new Worker(URL.createObjectURL(new Blob([WORKER], { type: 'text/javascript' })));
      wk.onmessage = (e) => {
        const d = e.data;
        if (d.meta) { this.n = d.n; this.fps = d.fps; if (this.mode === 'bitmap') { this.w = d.w; this.h = d.h; } return; }
        if (d.done) { this.done = true; return; }
        if (d.error) { console.warn('film', d.error); return; }
        if (d.bm) { this.frames[d.i] = d.bm; this.bm.set(d.i, d.bm); }
        else {
          this.frames[d.i] = d.blob;
          // pre-decode the opening frames while the film loads, so the first scroll never waits
          if (d.i < this.warm) this.want(d.i, true);
        }
        this.count++;
        if (!this.ready) { this.ready = true; this.onFirst && this.onFirst(); }
        this.onProgress && this.onProgress(this.count / (this.n || 1));
      };
      wk.postMessage({ url, w: this.w, h: this.h, q: opts.quality || 0.86, mode: this.mode, budget: (opts.budgetMB || 420) * 1048576 });
    }
    nearest(i) {
      if (this.frames[i]) return i;
      for (let k = 1; k < this.frames.length + 2; k++) {
        if (this.frames[i - k]) return i - k;
        if (this.frames[i + k]) return i + k;
      }
      return -1;
    }
    want(i, force) {
      if (this.mode === 'bitmap') return;
      if (i < 0 || this.bm.has(i) || this.pending.has(i) || !this.frames[i]) return;
      if (!force && this.pending.size >= this.MAXP) return; // nearest frames are asked first, the rest wait a tick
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
    // returns {b0, b1, a, j0, j1, key} for film time t (seconds), or null
    get(t) {
      if (!this.ready) return null;
      const max = (this.n || this.frames.length) - 1;
      const x = Math.min(max, Math.max(0, t * this.fps));
      const i0 = Math.floor(x), a = x - i0;
      if (this.mode !== 'bitmap') {
        if (i0 !== this.cur) this.dir = i0 > this.cur ? 1 : -1;
        // look further ahead the faster the film is being scrubbed
        this.vel = this.vel * 0.8 + Math.abs(i0 - this.cur) * 0.2;
        const ahead = Math.min(this.LRU - 8, Math.max(6, Math.round(6 + this.vel * 6)));
        this.want(i0); this.want(i0 + 1);
        for (let k = 1; k <= ahead; k++) this.want(i0 + k * this.dir);
        for (let k = 1; k <= 3; k++) this.want(i0 - k * this.dir);
      }
      this.cur = i0;
      const j0 = this.bm.has(i0) ? i0 : this.nearestBm(i0);
      const j1 = this.bm.has(i0 + 1) ? i0 + 1 : j0;
      if (j0 < 0) return null;
      const aa = j1 === j0 ? 0 : a;
      return { b0: this.bm.get(j0), b1: this.bm.get(j1), a: aa, j0, j1, key: j0 + ':' + j1 + ':' + Math.round(aa * 32) };
    }
    nearestBm(i) {
      if (this.mode === 'bitmap') { const k = this.nearest(i); return k; }
      let best = -1, bd = 1e9;
      for (const k of this.bm.keys()) { const d = Math.abs(k - i); if (d < bd) { bd = d; best = k; } }
      if (best < 0) this.want(this.nearest(i), true);
      return best;
    }
    // draw onto a 2D canvas (cover-fit to canvas size); returns true when drawn
    draw(ctx, t, fx = 0.5, fy = 0.5) {
      const f = this.get(t); if (!f) return false;
      const cw = ctx.canvas.width, ch = ctx.canvas.height;
      const key = f.key + '|' + cw + 'x' + ch + '|' + fx.toFixed(3) + ',' + fy.toFixed(3);
      if (key === this._last) return true; this._last = key;
      const sc = Math.max(cw / this.w, ch / this.h);
      const dw = this.w * sc, dh = this.h * sc, dx = (cw - dw) * fx, dy = (ch - dh) * fy;
      ctx.globalAlpha = 1; ctx.drawImage(f.b0, dx, dy, dw, dh);
      if (f.a > 0.02) { ctx.globalAlpha = f.a; ctx.drawImage(f.b1, dx, dy, dw, dh); ctx.globalAlpha = 1; }
      return true;
    }
  }
  window.BrantsyFilm = Film;
  // write a style only when its value really changes (unchanged writes still cost style work)
  const put = (el, k, v) => { const c = el._c || (el._c = {}); if (c[k] !== v) { c[k] = v; el.style[k] = v; } };
  // smooth wheel: turns mouse-wheel notches and trackpad flicks into one gliding scroll (Lenis-style).
  // Only on computers with a mouse or trackpad, never with reduced motion; any key, click or touch hands control back.
  const smoothWheel = (ms = 110) => {
    const RM = matchMedia('(prefers-reduced-motion: reduce)').matches;
    const S = { on: !RM && matchMedia('(pointer:fine)').matches, y: 0, to: 0, run: false, last: 0, ms, hold: false };
    const max = () => document.documentElement.scrollHeight - innerHeight;
    if (S.on) {
      addEventListener('wheel', (e) => {
        if (e.ctrlKey || S.hold || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
        if (document.body.style.overflow === 'hidden') return;
        const d = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? innerHeight : 1); e.preventDefault();
        if (!S.run) { S.y = S.to = scrollY; S.run = true; S.last = 0; }
        S.to = Math.min(max(), Math.max(0, S.to + d));
      }, { passive: false });
      const stop = () => { S.run = false; };
      addEventListener('keydown', stop); addEventListener('pointerdown', stop); addEventListener('touchstart', stop, { passive: true });
    }
    S.stop = () => { S.run = false; };
    // call once per animation frame, before reading scrollY
    S.tick = (now) => {
      if (!S.run) return;
      const dt = S.last ? Math.min(64, now - S.last) : 16.7; S.last = now;
      S.y += (S.to - S.y) * (1 - Math.exp(-dt / S.ms));
      if (Math.abs(S.to - S.y) < 0.4) { S.y = S.to; S.run = false; }
      scrollTo(0, S.y);
    };
    return S;
  };
  window.BX = {
    clamp: (v, a = 0, b = 1) => Math.min(b, Math.max(a, v)),
    lin: (t, a, b) => Math.min(1, Math.max(0, (t - a) / (b - a))),
    mix: (a, b, t) => a + (b - a) * t,
    eo: (x) => 1 - Math.pow(1 - x, 3), ei: (x) => x * x * x,
    eio: (x) => x < .5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2,
    smooth: (x) => x * x * (3 - 2 * x),
    knots: (K, t) => { if (t <= K[0][0]) return K[0][1]; for (let i = 0; i < K.length - 1; i++) { const [a, va] = K[i], [b, vb] = K[i + 1]; if (t <= b) return va + (vb - va) * (t - a) / (b - a); } return K[K.length - 1][1]; },
    put, smoothWheel,
    // opacity / transform / blur for one element, written only when the rounded values change
    show: (el, op, tf, blur) => {
      const o = Math.round(op * 1000) / 1000;
      put(el, 'opacity', String(o)); put(el, 'visibility', o < .01 ? 'hidden' : 'visible');
      if (o < .01) return; // hidden: skip transform and filter work entirely
      if (tf != null) put(el, 'transform', tf);
      const b = Math.round(blur * 4) / 4; // blur in quarter-pixel steps, so a nearly finished blur doesn't repaint every frame
      put(el, 'filter', b > .05 ? 'blur(' + b + 'px)' : 'none');
    },
    proxy: (u, w) => 'https://images.higgs.ai/?default=1&output=webp&url=' + encodeURIComponent(u) + '&w=' + w + '&q=85'
  };
})();
