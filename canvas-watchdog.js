// canvas-watchdog.js — 只观测，不改行为。把它注入 traffic-lab 页面即可记录尺寸突变。
// 注入方式（页面可见时）：await import('/canvas-watchdog.js?t=' + Date.now())
// 读日志：window.__cw.dump()  或  localStorage['canvaswatch']
(function () {
  if (window.__cw) { window.__cw.dump(); return 'already'; }

  var KEY = 'canvaswatch';
  var T0 = Date.now();
  var MAX = 400;

  function load() { try { return JSON.parse(localStorage.getItem(KEY) || '[]'); } catch (e) { return []; } }
  function save(a) { try { localStorage.setItem(KEY, JSON.stringify(a.slice(-MAX))); } catch (e) {} }
  var log = load();

  function stamp(t) {
    var d = new Date(t);
    function p(n, w) { n = '' + n; while (n.length < (w || 2)) n = '0' + n; return n; }
    return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds()) + '.' + p(d.getMilliseconds(), 3);
  }

  function geo() {
    var cs = document.querySelectorAll('canvas');
    var out = [];
    for (var i = 0; i < cs.length; i++) {
      var c = cs[i], r = c.getBoundingClientRect();
      out.push({
        i: i,
        buf: c.width + 'x' + c.height,          // 后备缓冲
        css: Math.round(r.width) + 'x' + Math.round(r.height), // 布局尺寸
        cw: c.clientWidth, ch: c.clientHeight,
        zero: (c.width === 0 || c.height === 0 || c.clientWidth === 0 || c.clientHeight === 0)
      });
    }
    var vv = window.visualViewport;
    return {
      t: Date.now(), clk: stamp(Date.now()), up: Math.round(performance.now()),
      win: innerWidth + 'x' + innerHeight,
      vv: vv ? Math.round(vv.width) + 'x' + Math.round(vv.height) + '@' + vv.scale.toFixed(2) : 'n/a',
      dpr: window.devicePixelRatio,
      doc: document.documentElement.clientWidth + 'x' + document.documentElement.clientHeight,
      vis: document.visibilityState,
      canvases: out
    };
  }

  function push(tag, extra, force) {
    var g = geo();
    g.tag = tag;
    if (extra) g.extra = extra;
    var last = log[log.length - 1];
    var changed = !last || last.win !== g.win || last.vv !== g.vv || last.dpr !== g.dpr ||
                  JSON.stringify(last.canvases) !== JSON.stringify(g.canvases);
    if (!changed && !force) return;
    log.push(g);
    save(log);
  }

  // 1) 抓 canvas 后备缓冲被写 0 的确切时刻 + 调用栈
  try {
    var proto = HTMLCanvasElement.prototype;
    ['width', 'height'].forEach(function (prop) {
      var d = Object.getOwnPropertyDescriptor(proto, prop);
      if (!d || !d.set) return;
      Object.defineProperty(proto, prop, {
        configurable: true,
        enumerable: d.enumerable,
        get: d.get,
        set: function (v) {
          var old = d.get.call(this);
          d.set.call(this, v);
          if (v === 0 || old === 0) {
            var st = '';
            try { throw new Error('x'); } catch (e) { st = (e.stack || '').split('\n').slice(2, 5).join(' | '); }
            log.push({ t: Date.now(), clk: stamp(Date.now()), tag: 'SET',
                       extra: prop + ' ' + old + ' -> ' + v, stack: st, vis: document.visibilityState });
            save(log);
          }
        }
      });
    });
  } catch (e) {}

  // 2) rAF 心跳：页面"活着但不出帧"能被抓到
  var frames = 0, lastFrame = performance.now(), stall = 0;
  var raf = window.requestAnimationFrame.bind(window);
  window.requestAnimationFrame = function (cb) {
    return raf(function (ts) {
      frames++;
      var now = performance.now();
      if (now - lastFrame > 1200 && document.visibilityState === 'visible') {
        stall++;
        log.push({ t: Date.now(), clk: stamp(Date.now()), tag: 'RAF_STALL',
                   extra: Math.round(now - lastFrame) + 'ms', vis: document.visibilityState });
        save(log);
      }
      lastFrame = now;
      return cb(ts);
    });
  };

  // 3) 生命周期与尺寸事件
  ['visibilitychange', 'freeze', 'resume', 'pageshow', 'pagehide', 'orientationchange'].forEach(function (t) {
    window.addEventListener(t, function () { push(t, 'vis=' + document.visibilityState, true); }, true);
  });
  window.addEventListener('resize', function () { push('resize', '', true); }, true);
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', function () { push('vv-resize', '', true); });
  }

  // 4) 常驻采样（尺寸一变就记一条）
  setInterval(function () {
    push('tick', 'frames=' + frames + ' stall=' + stall, false);
  }, 250);

  push('install', 'url=' + location.href, true);

  window.__cw = {
    dump: function () {
      var a = load();
      var zero = a.filter(function (x) { return x.canvases && x.canvases.some(function (c) { return c.zero; }); });
      return {
        entries: a.length,
        zeroEntries: zero.length,
        firstZero: zero[0] || null,
        frames: frames,
        stall: stall,
        tail: a.slice(-12)
      };
    },
    reset: function () { log = []; save(log); return 'cleared'; },
    geo: geo
  };
  return 'installed';
})();
