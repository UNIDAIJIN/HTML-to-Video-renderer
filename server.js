/**
 * HTML Movie Maker - Server
 *
 * CDP仮想時間制御 + OfflineAudioContext で
 * 映像・音声ともにマシン速度完全非依存でレンダリングする。
 *
 * 起動: node server.js
 * UI:   http://localhost:3000
 */

const express   = require('express');
const puppeteer = require('puppeteer-core');
const { spawn } = require('child_process');
const fs   = require('fs');
const fsp  = fs.promises;
const path = require('path');
const os   = require('os');
const crypto = require('crypto');

const app = express();
app.use(express.json({ limit: '200mb' }));
app.use(express.static(__dirname));

// プロジェクトフォルダを動的にサーブ (/project/* → app._projectPath/*)
app.use('/project', (req, res, next) => {
  const base = app._projectPath;
  if (!base) return res.status(404).send('プロジェクトパス未設定');
  const filePath = path.join(base, req.path);
  if (!filePath.startsWith(base)) return res.status(403).send('Forbidden');
  res.sendFile(filePath, err => { if (err) next(); });
});

const jobs = new Map();

// ─────────────────────────────────────────────
//  Chrome パス検出
// ─────────────────────────────────────────────
function findChrome() {
  const candidates = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium-browser',
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function checkFfmpeg() {
  return new Promise(resolve => {
    const p = spawn('ffmpeg', ['-version']);
    p.on('close', code => resolve(code === 0));
    p.on('error', () => resolve(false));
  });
}

// ─────────────────────────────────────────────
//  時間制御 注入スクリプト
//
//  evaluateOnNewDocument で全スクリプトより先に実行し、
//  rAF / Date.now / performance.now / setTimeout / setInterval
//  を乗っ取る。フレームループは page.evaluate(() => __step()) で制御。
// ─────────────────────────────────────────────
const TIME_CONTROL_SCRIPT = `(function(){
  var __t = 0, __dt = 1000/60, __rq = [], __tmr = [], __tid = 0;
  var __videos = []; // {el, startTime(ms)}

  window.__ctrl = {
    setFps: function(fps) { __dt = 1000/fps; },
    step: function() {
      __t += __dt;
      var cbs = __rq.splice(0);
      for (var i = 0; i < cbs.length; i++) { if (cbs[i]) cbs[i](__t); }
      var now = __t;
      __tmr = __tmr.filter(function(t) {
        if (t.at <= now) { t.fn(); if (t.rep) { t.at += t.d; return true; } return false; }
        return true;
      });
    },
    // 仮想時間に合わせて全 <video> の currentTime を更新し、seeked を待つ
    syncVideos: function() {
      return Promise.all(__videos.map(function(v) {
        var vt = (__t - v.startTime) / 1000;
        if (vt < 0) vt = 0;
        // ループ対応
        if (v.el.loop && v.el.duration && isFinite(v.el.duration) && vt > v.el.duration) {
          vt = vt % v.el.duration;
        }
        if (Math.abs(v.el.currentTime - vt) < 0.0001) return Promise.resolve();
        return new Promise(function(resolve) {
          var done = false;
          var finish = function() {
            if (done) return; done = true;
            v.el.removeEventListener('seeked', finish);
            v.el.removeEventListener('error', finish);
            resolve();
          };
          v.el.addEventListener('seeked', finish);
          v.el.addEventListener('error', finish);
          v.el.currentTime = vt;
          // フォールバック: 200ms 待っても seeked が来なければ続行
          setTimeout(finish, 200);
        });
      }));
    },
    getTime: function() { return __t; },
  };

  // <video>.play() を乗っ取り: 自動再生を止めて仮想時間で制御
  var _origVideoPlay = HTMLVideoElement.prototype.play;
  HTMLVideoElement.prototype.play = function() {
    var el = this;
    var already = __videos.some(function(v) { return v.el === el; });
    if (!already) __videos.push({ el: el, startTime: __t });
    // 実際には再生させない（currentTime は syncVideos で制御）
    return Promise.resolve();
  };
  HTMLVideoElement.prototype.pause = function() {};

  window.requestAnimationFrame = function(cb) { __rq.push(cb); return __rq.length; };
  window.cancelAnimationFrame = function(id) { if (__rq[id-1]) __rq[id-1] = null; };
  Date.now = function() { return Math.round(__t); };
  performance.now = function() { return __t; };
  window.setTimeout  = function(fn,d) { var id=++__tid; __tmr.push({id:id,fn:fn,at:__t+(d||0),rep:false}); return id; };
  window.setInterval = function(fn,d) { var id=++__tid; __tmr.push({id:id,fn:fn,at:__t+(d||0),d:d,rep:true}); return id; };
  window.clearTimeout = window.clearInterval = function(id) { __tmr=__tmr.filter(function(t){return t.id!==id;}); };
}());`;

// ─────────────────────────────────────────────
//  音声キャプチャ用 注入スクリプト
//
//  Audio() コンストラクタ と <audio> 要素の play() を乗っ取り、
//  「いつ・何を・どんな設定で鳴らしたか」だけを仮想時刻付きで記録する。
//  実際の音声は一切鳴らさない（ヘッドレスなので鳴らせない）。
//  フレームキャプチャ後に OfflineAudioContext で一括レンダリングする。
// ─────────────────────────────────────────────
const AUDIO_CAPTURE_SCRIPT = `<script>(function(){
  window.__audioLog = [];  // {src, startTime(s), loop, volume, offset}

  // ── new Audio(src) / Audio() の乗っ取り ──
  var _NativeAudio = window.Audio;
  function FakeAudio(src) {
    this.src = src || '';
    this.loop = false;
    this.volume = 1.0;
    this.currentTime = 0;
    this.paused = true;
    this.ended = false;
    this.duration = NaN;
    this._listeners = {};
  }
  FakeAudio.prototype.play = function() {
    this.paused = false;
    var entry = {
      src: this.src,
      startTime: (window.__ctrl ? window.__ctrl.getTime() : 0) / 1000,
      loop:   this.loop,
      volume: this.volume,
      offset: this.currentTime,
      endTime: null,  // null = 最後まで再生
    };
    window.__audioLog.push(entry);
    this._currentEntry = entry;
    var self = this;
    // canplaythrough / loadeddata イベントを即時発火して初期化コードを通す
    ['canplaythrough','loadeddata','loadedmetadata'].forEach(function(t) {
      var cbs = self._listeners[t] || [];
      cbs.forEach(function(cb){ try{ cb({target:self}); }catch(e){} });
    });
    return Promise.resolve();
  };
  FakeAudio.prototype.pause = function() {
    this.paused = true;
    if (this._currentEntry) {
      this._currentEntry.endTime = (window.__ctrl ? window.__ctrl.getTime() : 0) / 1000;
      this._currentEntry = null;
    }
  };
  FakeAudio.prototype.load  = function() {};
  FakeAudio.prototype.addEventListener = function(type, fn) {
    (this._listeners[type] = this._listeners[type] || []).push(fn);
  };
  FakeAudio.prototype.removeEventListener = function(type, fn) {
    var list = this._listeners[type] || [];
    this._listeners[type] = list.filter(function(f){ return f !== fn; });
  };
  FakeAudio.prototype.dispatchEvent = function(){};
  window.Audio = FakeAudio;

  // ── <audio> 要素の play() の乗っ取り ──
  var _origPlay = HTMLAudioElement.prototype.play;
  HTMLAudioElement.prototype.play = function() {
    var entry = {
      src: this.src || this.currentSrc || this.getAttribute('src') || '',
      startTime: (window.__ctrl ? window.__ctrl.getTime() : 0) / 1000,
      loop:   this.loop,
      volume: this.volume,
      offset: this.currentTime,
      endTime: null,
    };
    window.__audioLog.push(entry);
    this._currentEntry = entry;
    return Promise.resolve();
  };
  HTMLAudioElement.prototype.pause = function() {
    if (this._currentEntry) {
      this._currentEntry.endTime = (window.__ctrl ? window.__ctrl.getTime() : 0) / 1000;
      this._currentEntry = null;
    }
  };

}());<\/script>`;

// ─────────────────────────────────────────────
//  AudioContext インターセプト用スクリプト生成
//  new AudioContext() を OfflineAudioContext ベースの Fake に差し替え、
//  currentTime を仮想時間に向け、フレームキャプチャ後に一括レンダリングする。
// ─────────────────────────────────────────────
function makeAudioContextScript(duration) {
  return `(function(){
  var __sr = 44100;
  var __offCtx = new OfflineAudioContext(2, Math.ceil(__sr * ${duration}), __sr);
  var __fakeInst = null;

  function FakeACtx() {
    this.destination  = __offCtx.destination;
    this.sampleRate   = __offCtx.sampleRate;
    this.state        = 'running';
    this.listener     = __offCtx.listener;
  }
  Object.defineProperty(FakeACtx.prototype, 'currentTime', {
    get: function() { return window.__ctrl ? window.__ctrl.getTime() / 1000 : 0; }
  });
  var _proxy = ['createGain','createOscillator','createBuffer','createBufferSource',
    'createDynamicsCompressor','createBiquadFilter','createDelay','createConvolver',
    'createPanner','createStereoPanner','createAnalyser','createWaveShaper',
    'createPeriodicWave','decodeAudioData'];
  _proxy.forEach(function(m) {
    FakeACtx.prototype[m] = function() { return __offCtx[m].apply(__offCtx, arguments); };
  });
  FakeACtx.prototype.resume  = function() { return Promise.resolve(); };
  FakeACtx.prototype.suspend = function() { return Promise.resolve(); };
  FakeACtx.prototype.close   = function() { return Promise.resolve(); };

  function FakeACtor() {
    if (!__fakeInst) __fakeInst = new FakeACtx();
    return __fakeInst;
  }
  FakeACtor.prototype = FakeACtx.prototype;
  window.AudioContext = FakeACtor;
  window.webkitAudioContext = FakeACtor;

  // フレームキャプチャ後にサーバーから呼ばれる
  window.__renderAudioContext = async function() {
    var rendered = await __offCtx.startRendering();
    var L = rendered.getChannelData(0);
    var R = rendered.numberOfChannels > 1 ? rendered.getChannelData(1) : L;
    var out = new Float32Array(L.length * 2);
    for (var j = 0; j < L.length; j++) { out[j*2] = L[j]; out[j*2+1] = R[j]; }
    // Base64 で転送
    var bytes = new Uint8Array(out.buffer);
    var binary = '';
    var cs = 8192;
    for (var i = 0; i < bytes.length; i += cs) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + cs));
    }
    return { b64: btoa(binary), sampleRate: __sr, channels: 2, length: L.length };
  };
}());`;
}

// HTMLの <head> 先頭に音声キャプチャスクリプトを注入
function injectAudioCapture(html) {
  if (/<head>/i.test(html))      return html.replace(/<head>/i, '<head>' + AUDIO_CAPTURE_SCRIPT);
  if (/<html[^>]*>/i.test(html)) return html.replace(/<html[^>]*>/, m => m + '<head>' + AUDIO_CAPTURE_SCRIPT + '</head>');
  return AUDIO_CAPTURE_SCRIPT + html;
}

// ─────────────────────────────────────────────
//  音声ファイルパス解決 (src URL → ローカルパス)
// ─────────────────────────────────────────────
function resolveAudioPath(src, projectPath) {
  if (!src) return null;
  // data: URI や外部 URL はスキップ
  if (src.startsWith('data:') || /^https?:\/\/(?!localhost)/.test(src)) return null;
  // localhost サーバー URL → /project/ 以下をプロジェクトパスに変換
  if (src.startsWith('http://localhost:')) {
    try {
      const u = new URL(src);
      const rel = u.pathname.replace(/^\/project\//, '');
      return projectPath ? path.join(projectPath, rel) : null;
    } catch { return null; }
  }
  // 絶対パス
  if (path.isAbsolute(src)) return fs.existsSync(src) ? src : null;
  // 相対パス
  if (!projectPath) return null;
  return path.join(projectPath, src);
}

// ─────────────────────────────────────────────
//  音声ログ → ffmpeg でミックスして WAV 出力
// ─────────────────────────────────────────────
async function mixAudioFfmpeg(audioLog, projectPath, duration, tmpDir) {
  if (!audioLog || audioLog.length === 0) return null;

  // 解決できるファイルだけ使う
  const tracks = audioLog.map(ev => ({
    ...ev,
    filePath: resolveAudioPath(ev.src, projectPath),
  })).filter(ev => ev.filePath && fs.existsSync(ev.filePath));

  if (tracks.length === 0) return null;

  const wavPath = path.join(tmpDir, 'bgm.wav');
  const args    = [];

  // 入力ファイル
  for (const tr of tracks) {
    if (tr.loop) args.push('-stream_loop', '-1');
    args.push('-i', tr.filePath);
  }

  // filter_complex: 各トラックを遅延・音量調整してミックス
  const streams = [];
  let filter = '';
  for (let i = 0; i < tracks.length; i++) {
    const tr      = tracks[i];
    const delayMs = Math.round(Math.max(0, tr.startTime || 0) * 1000);
    const vol     = (tr.volume != null && tr.volume > 0) ? tr.volume : 1.0;
    const tag     = `a${i}`;
    // endTime が記録されている場合は再生時間をそこで打ち切る
    const playDuration = (tr.endTime != null)
      ? Math.max(0, tr.endTime - (tr.startTime || 0))
      : duration;
    filter += `[${i}:a]adelay=${delayMs}|${delayMs},atrim=duration=${playDuration},volume=${vol}[${tag}];`;
    streams.push(`[${tag}]`);
  }
  filter += `${streams.join('')}amix=inputs=${tracks.length}:normalize=0[aout]`;

  args.push('-filter_complex', filter, '-map', '[aout]', '-t', String(duration), '-y', wavPath);

  await new Promise((resolve, reject) => {
    const ff = spawn('ffmpeg', args);
    let stderr = '';
    ff.stderr.on('data', d => { stderr += d; });
    ff.on('close', code => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg audio mix 失敗 (code ${code})\n${stderr.slice(-600)}`));
    });
    ff.on('error', err => reject(new Error(`ffmpeg 起動失敗: ${err.message}`)));
  });

  return wavPath;
}

// ─────────────────────────────────────────────
//  Float32 インターリーブ → WAV バッファ
// ─────────────────────────────────────────────
function float32ToWav(f32, sampleRate, channels) {
  const numSamples = f32.length / channels;
  const buf = Buffer.alloc(44 + numSamples * channels * 2);
  let o = 0;
  buf.write('RIFF', o); o += 4;
  buf.writeUInt32LE(36 + numSamples * channels * 2, o); o += 4;
  buf.write('WAVE', o); o += 4;
  buf.write('fmt ', o); o += 4;
  buf.writeUInt32LE(16, o); o += 4;
  buf.writeUInt16LE(1, o);  o += 2;
  buf.writeUInt16LE(channels, o); o += 2;
  buf.writeUInt32LE(sampleRate, o); o += 4;
  buf.writeUInt32LE(sampleRate * channels * 2, o); o += 4;
  buf.writeUInt16LE(channels * 2, o); o += 2;
  buf.writeUInt16LE(16, o); o += 2;
  buf.write('data', o); o += 4;
  buf.writeUInt32LE(numSamples * channels * 2, o); o += 4;
  for (let i = 0; i < f32.length; i++) {
    const s = Math.max(-1, Math.min(1, f32[i]));
    buf.writeInt16LE(Math.round(s * 32767), o);
    o += 2;
  }
  return buf;
}

// ─────────────────────────────────────────────
//  レンダリングエンドポイント (SSE)
// ─────────────────────────────────────────────
app.post('/render', async (req, res) => {
  const {
    html,
    fps         = 60,
    duration    = 5,
    width       = 1280,
    height      = 720,
    bitrate     = 8_000_000,
    format      = 'mp4',
    trigger     = '',   // CSSセレクタ: クリックで開始するボタンなど
    projectPath = '',   // ローカルプロジェクトフォルダのパス (指定時はgoto使用)
  } = req.body;

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const send = data => res.write(`data: ${JSON.stringify(data)}\n\n`);

  const chromePath = findChrome();
  if (!chromePath) {
    send({ type: 'error', message: 'Google Chrome が見つかりません。' });
    return res.end();
  }
  if (!await checkFfmpeg()) {
    send({ type: 'error', message: 'ffmpeg が見つかりません。brew install ffmpeg を実行してください。' });
    return res.end();
  }

  const jobId       = crypto.randomUUID();
  const tmpDir      = await fsp.mkdtemp(path.join(os.tmpdir(), 'hmm-'));
  const totalFrames = Math.round(fps * duration);
  const frameMs     = 1000 / fps;

  send({ type: 'start', totalFrames, jobId });
  console.log(`[${jobId}] 開始: ${totalFrames}フレーム @ ${fps}fps ${width}x${height}`);

  let browser;
  try {
    browser = await puppeteer.launch({
      executablePath: chromePath,
      headless: true,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-gpu',
        '--disable-web-security',
        '--allow-file-access-from-files',
      ],
    });

    const page = await browser.newPage();
    await page.setViewport({ width, height, deviceScaleFactor: 1 });

    // ── ① 時間制御 + 音声キャプチャをページより先に注入 ──
    // evaluateOnNewDocument はどんな読み込み方法でも全スクリプトより先に実行される
    // → rAF/タイマーをページロード中から完全に乗っ取り、自動実行させない
    await page.evaluateOnNewDocument(TIME_CONTROL_SCRIPT);
    const audioScriptBody = AUDIO_CAPTURE_SCRIPT
      .replace(/^<script>/, '')
      .replace(/<\/script>$/, '');
    await page.evaluateOnNewDocument(audioScriptBody);
    await page.evaluateOnNewDocument(makeAudioContextScript(duration));

    // ── ② ページ読み込み ──
    if (projectPath && fs.existsSync(projectPath)) {
      req.app._projectPath = projectPath;
      if (html) {
        const tmpHtmlPath = path.join(projectPath, '__hmm_entry__.html');
        await fsp.writeFile(tmpHtmlPath, html);
        await page.goto(`http://localhost:${PORT}/project/__hmm_entry__.html`, { waitUntil: 'load', timeout: 15000 });
        await fsp.unlink(tmpHtmlPath).catch(() => {});
      } else {
        await page.goto(`http://localhost:${PORT}/project/index.html`, { waitUntil: 'load', timeout: 15000 });
      }
    } else {
      await page.setContent(html, { waitUntil: 'load', timeout: 15000 });
    }

    // ── ③ FPS設定 ──
    await page.evaluate(f => window.__ctrl && window.__ctrl.setFps(f), fps);

    // ── ④ トリガークリック ──
    // rAF/タイマーは止まっているのでクリック後もアニメは動かない
    if (trigger) {
      send({ type: 'encoding', message: `"${trigger}" をクリック中...` });
      try {
        await page.waitForSelector(trigger, { timeout: 5000 });
        await page.click(trigger);
        console.log(`[${jobId}] トリガークリック: ${trigger}`);
        // Promise.resolve等のマイクロタスクを処理させる
        await new Promise(r => setTimeout(r, 50));
      } catch (e) {
        console.warn(`[${jobId}] トリガー未検出: ${e.message}`);
        send({ type: 'encoding', message: `⚠ "${trigger}" が見つからず続行` });
      }
    }

    // ── ⑤ 映像フレームループ ──
    // __step() を呼ぶたびに rAF コールバックが1回分だけ実行される
    // マシン速度に完全非依存・フレーム落ちなし
    for (let f = 0; f < totalFrames; f++) {
      await page.evaluate(() => window.__ctrl.step());
      // <video> 要素の currentTime を仮想時間に同期してから撮影
      await page.evaluate(() => window.__ctrl.syncVideos());

      const png = await page.screenshot({
        type: 'png',
        clip: { x: 0, y: 0, width, height },
      });
      await fsp.writeFile(path.join(tmpDir, `f${String(f).padStart(6, '0')}.png`), png);

      send({ type: 'progress', frame: f + 1, total: totalFrames });
      if ((f + 1) % 30 === 0) console.log(`[${jobId}] ${f + 1}/${totalFrames}`);
    }

    // ── 音声ログ取得 → ffmpeg でサーバー側ミックス (new Audio() 系) ──
    const audioLog = await page.evaluate(() => (window.__audioLog || []).map(e => ({
      src: e.src, startTime: e.startTime, loop: e.loop, volume: e.volume, offset: e.offset,
    })));
    const debugMsg = `音声ログ (${audioLog.length}件): ${JSON.stringify(audioLog)}`;
    console.log(`[${jobId}] ${debugMsg}`);
    await fsp.writeFile(path.join(os.homedir(), 'Desktop', 'hmm_audio_debug.txt'), debugMsg);

    // ── AudioContext (SE) をオフラインレンダリング ──
    send({ type: 'encoding', message: '音声をレンダリング中...' });
    let bgmWavPath = null;
    let seWavPath  = null;

    try {
      bgmWavPath = await mixAudioFfmpeg(audioLog, projectPath || '', duration, tmpDir);
      if (bgmWavPath) console.log(`[${jobId}] BGMミックス完了`);
    } catch (e) {
      console.warn(`[${jobId}] BGMミックスをスキップ:`, e.message);
    }

    try {
      const acResult = await page.evaluate(() =>
        window.__renderAudioContext ? window.__renderAudioContext() : null
      );
      if (acResult && acResult.b64) {
        const buf = Buffer.from(acResult.b64, 'base64');
        const f32 = new Float32Array(buf.buffer, buf.byteOffset, buf.length / 4);
        const wav = float32ToWav(f32, acResult.sampleRate, acResult.channels);
        seWavPath = path.join(tmpDir, 'se.wav');
        await fsp.writeFile(seWavPath, wav);
        console.log(`[${jobId}] SEレンダリング完了: ${(wav.length/1024).toFixed(0)}KB`);
      }
    } catch (e) {
      console.warn(`[${jobId}] SEレンダリングをスキップ:`, e.message);
    }

    await browser.close();
    browser = null;

    // BGM + SE を合成
    let wavPath = null;
    if (bgmWavPath && seWavPath) {
      wavPath = path.join(tmpDir, 'audio.wav');
      await new Promise((resolve, reject) => {
        const ff = spawn('ffmpeg', [
          '-i', bgmWavPath, '-i', seWavPath,
          '-filter_complex', 'amix=inputs=2:normalize=0[aout]',
          '-map', '[aout]', '-t', String(duration), '-y', wavPath,
        ]);
        let e = ''; ff.stderr.on('data', d => { e += d; });
        ff.on('close', c => c === 0 ? resolve() : reject(new Error(e.slice(-400))));
        ff.on('error', err => reject(err));
      });
      console.log(`[${jobId}] BGM+SE ミックス完了`);
    } else {
      wavPath = bgmWavPath || seWavPath;
    }

    // ── ffmpeg エンコード ──
    send({ type: 'encoding', message: `ffmpeg エンコード中... (${wavPath ? '音声あり' : '映像のみ'})` });
    const ext     = format === 'webm' ? 'webm' : 'mp4';
    const outPath = path.join(tmpDir, `output.${ext}`);

    await encodeVideo({ tmpDir, fps, bitrate, outPath, format, wavPath });

    const stat = await fsp.stat(outPath);
    console.log(`[${jobId}] 完了: ${(stat.size / 1024 / 1024).toFixed(2)} MB`);

    // デスクトップにも自動コピー（ダウンロードリンク期限切れ対策）
    const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const desktopCopy = path.join(os.homedir(), 'Desktop', `hmm_${ts}.${ext}`);
    await fsp.copyFile(outPath, desktopCopy);
    console.log(`[${jobId}] デスクトップに保存: ${desktopCopy}`);

    jobs.set(jobId, { outPath, tmpDir, format, size: stat.size });
    setTimeout(() => cleanupJob(jobId), 60 * 60 * 1000); // 1時間に延長

    send({ type: 'done', jobId, downloadUrl: `/download/${jobId}`, size: stat.size, hasAudio: !!wavPath, desktopPath: desktopCopy });
    res.end();

  } catch (err) {
    console.error(`[${jobId}] エラー:`, err);
    send({ type: 'error', message: err.message });
    res.end();
    browser?.close();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

// ─────────────────────────────────────────────
//  ダウンロード
// ─────────────────────────────────────────────
app.get('/download/:jobId', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) return res.status(404).send('ジョブが見つかりません（期限切れかも）');
  const ext = job.format === 'webm' ? 'webm' : 'mp4';
  res.download(job.outPath, `render_${req.params.jobId.slice(0, 8)}.${ext}`);
});

// ─────────────────────────────────────────────
//  ffmpeg: 映像 + 音声(任意) → 動画ファイル
// ─────────────────────────────────────────────
function encodeVideo({ tmpDir, fps, bitrate, outPath, format, wavPath }) {
  return new Promise((resolve, reject) => {
    const imgInput = path.join(tmpDir, 'f%06d.png');

    // 入力
    const args = ['-framerate', String(fps), '-i', imgInput];
    if (wavPath) args.push('-i', wavPath);

    // 映像コーデック
    if (format === 'webm') {
      args.push('-c:v', 'libvpx-vp9', '-b:v', String(bitrate), '-pix_fmt', 'yuv420p');
    } else {
      args.push('-c:v', 'libx264', '-b:v', String(bitrate), '-pix_fmt', 'yuv420p', '-movflags', '+faststart');
    }

    // 音声コーデック
    if (wavPath) {
      if (format === 'webm') {
        args.push('-c:a', 'libopus', '-b:a', '128k');
      } else {
        args.push('-c:a', 'aac', '-b:a', '192k');
      }
      // 映像・音声の長さを映像側に合わせる
      args.push('-shortest');
    }

    args.push('-y', outPath);

    const ff = spawn('ffmpeg', args);
    let stderr = '';
    ff.stderr.on('data', d => { stderr += d; });
    ff.on('close', code => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg 終了コード ${code}\n${stderr.slice(-800)}`));
    });
    ff.on('error', err => reject(new Error(`ffmpeg 起動失敗: ${err.message}`)));
  });
}

// ─────────────────────────────────────────────
//  クリーンアップ
// ─────────────────────────────────────────────
async function cleanupJob(jobId) {
  const job = jobs.get(jobId);
  if (!job) return;
  jobs.delete(jobId);
  await fsp.rm(job.tmpDir, { recursive: true, force: true });
  console.log(`[${jobId}] クリーンアップ完了`);
}

// ─────────────────────────────────────────────
//  起動
// ─────────────────────────────────────────────
const PORT = 3000;
app.listen(PORT, () => {
  const chrome = findChrome();
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log(' HTML Movie Maker サーバー起動');
  console.log(` http://localhost:${PORT}`);
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log(` Chrome: ${chrome || '❌ 見つかりません'}`);
  checkFfmpeg().then(ok => console.log(` ffmpeg: ${ok ? '✅' : '❌ brew install ffmpeg'}`));
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
});
