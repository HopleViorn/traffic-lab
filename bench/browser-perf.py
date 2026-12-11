#!/usr/bin/env python3
"""浏览器帧率 / 实际倍率基准（Playwright + 无头 Chromium）。

两种场景：
  harness  /bench/perf.html：仿真 + Canvas，不启动 UI。测固定高峰下的真实 rAF FPS、
           单帧 work / sim / draw 分项，以及 480× 的实际达成率。
  page     /?fresh&population=N&seed=...&backend=local|worker：完整主页面（UI + DOM），
           用 __PERSON_LAB__.fastForward / setPlayback / getSummary / getPlaybackStatus
           测「实际倍率」。旧版页面没有这些方法时退化为 tick + speed 赋值。

--rev HEAD 会用 `git archive` 把该版本的整棵树解到临时目录，再叠加工作区的
bench/perf.html + perf.js，从而在原版源码上测浏览器基线，不受未提交修改影响。
静态服务由脚本内置，无需 vite / 额外依赖。

依赖：本机已装的 Python Playwright（/root/miniconda3）与 Chromium 缓存：
  python3 bench/browser-perf.py --mode harness --n 400 --rev HEAD --label before-head

结果写入 bench/results/browser-<label>.json。
"""

import argparse
import functools
import html
import http.server
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
RESULTS = HERE / "results"


def materialize(rev: str | None):
    """返回 (站点根目录, 清理函数, 来源描述)。"""
    if not rev:
        return ROOT, lambda: None, {"source": "worktree", "rev": None}
    tmp = Path(tempfile.mkdtemp(prefix="traffic-lab-browser-"))
    archive = subprocess.run(
        ["git", "archive", "--format=tar", rev], cwd=ROOT, check=True, capture_output=True
    ).stdout
    subprocess.run(["tar", "-x", "-C", str(tmp)], input=archive, check=True)
    # perf harness 是未提交的新文件，从工作区叠加；它只依赖 src/。
    (tmp / "bench").mkdir(exist_ok=True)
    for name in ("perf.html", "perf.js"):
        shutil.copy2(HERE / name, tmp / "bench" / name)
    resolved = subprocess.run(
        ["git", "rev-parse", rev], cwd=ROOT, check=True, capture_output=True, text=True
    ).stdout.strip()
    return tmp, lambda: shutil.rmtree(tmp, ignore_errors=True), {"source": "git", "rev": resolved}


def snapshot_worktree():
    """把工作区的 index.html + src/ 拷到临时目录，避免 vite HMR 在测量中途热重载。"""
    tmp = Path(tempfile.mkdtemp(prefix="traffic-lab-page-"))
    shutil.copy2(ROOT / "index.html", tmp / "index.html")
    shutil.copytree(ROOT / "src", tmp / "src")
    (tmp / "bench").mkdir(exist_ok=True)
    for name in ("perf.html", "perf.js"):
        shutil.copy2(HERE / name, tmp / "bench" / name)
    head = subprocess.run(
        ["git", "rev-parse", "HEAD"], cwd=ROOT, capture_output=True, text=True
    ).stdout.strip()
    return tmp, lambda: shutil.rmtree(tmp, ignore_errors=True), {"source": "worktree-snapshot", "rev": head}


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass


def serve(root: Path):
    handler = functools.partial(QuietHandler, directory=str(root))
    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    port = httpd.server_address[1]
    return httpd, f"http://127.0.0.1:{port}", lambda: httpd.shutdown()


# 页面内 rAF 采样：返回真实帧间隔与仿真推进量。不伪造帧，headless 该多少就是多少。
RafSampler = r"""
async ({ seconds, speed }) => {
  const api = window.__PERSON_LAB__ || {};
  const hasSetPlayback = typeof api.setPlayback === 'function';
  if (hasSetPlayback) await api.setPlayback({ speed, paused: false });
  else if (window.bench?.sim) window.bench.sim.speed = speed;
  const summary = () => (api.getSummary
    ? api.getSummary()
    : api.getState
      ? { simTime: api.getState().simTime, cars: api.getState().cars }
      : { simTime: window.bench.sim.time, cars: window.bench.sim.cars.length });
  const status = () => (api.getPlaybackStatus
    ? api.getPlaybackStatus()
    : { targetSpeed: speed, backend: api.getState ? 'page-legacy' : 'harness' });
  const t0 = performance.now();
  const s0 = summary().simTime;
  const intervals = [];
  let last = t0;
  await new Promise(resolve => {
    function frame(ts) {
      intervals.push(ts - last);
      last = ts;
      if (performance.now() - t0 < seconds * 1000) requestAnimationFrame(frame);
      else resolve();
    }
    requestAnimationFrame(frame);
  });
  const wall = performance.now() - t0;
  const s1 = summary().simTime;
  const q = (a, p) => { const b = [...a].sort((x, y) => x - y); return b[Math.min(b.length - 1, Math.floor(b.length * p))]; };
  const mean = a => a.reduce((s, v) => s + v, 0) / a.length;
  return {
    frames: intervals.length,
    fps: intervals.length / (wall / 1000),
    wallMs: wall,
    intervalP50: q(intervals, 0.5), intervalP95: q(intervals, 0.95), intervalMax: Math.max(...intervals),
    simStart: s0, simEnd: s1, simAdvanced: s1 - s0,
    actualSpeed: (s1 - s0) / (wall / 1000),
    targetSpeed: speed,
    achievedPct: 100 * ((s1 - s0) / (wall / 1000)) / speed,
    status: status(),
    summary: summary()
  };
}
"""


def run_harness(page, base, n, seed, warmup, seconds):
    page.goto(f"{base}/bench/perf.html?n={n}&seed={seed}&metro=1", wait_until="load")
    page.wait_for_function("window.benchReady === true", timeout=120_000)
    init = page.evaluate("window.bench.init()")
    ff = page.evaluate("(w) => window.bench.fastForward(w)", warmup)
    state = page.evaluate("window.bench.stats()")
    draw = page.evaluate("window.bench.drawBench({ samples: 20, sync: true })")
    budget = page.evaluate("window.bench.budgetBench({ samples: 40, steps: 1, draw: true })")
    # peakFrameBench 自带与 main.js 相同的 rAF 主循环 + 8ms/帧仿真预算，返回真实 FPS
    # 和实际推进倍率；此时已经处在高峰，peakAt 检查不会再次快进。
    frames = page.evaluate(
        "(o) => window.bench.peakFrameBench(o)",
        {"speed": 480, "seconds": seconds, "peakAt": warmup},
    )
    calib = page.evaluate("window.bench.cpuCalib()")
    return {
        "mode": "harness", "n": n, "seed": seed,
        "init": init, "fastForward": ff, "peakState": state,
        "draw": draw, "budget": budget, "frames": frames, "calib": calib,
    }


def run_page(page, base, n, seed, backend, warmup, seconds):
    query = f"?fresh&population={n}&seed={seed}&backend={backend}"
    started = time.perf_counter()
    page.goto(base + "/" + query, wait_until="load")
    page.wait_for_function(
        "window.__PERSON_LAB__ && (window.__PERSON_LAB__.getSummary || window.__PERSON_LAB__.getState)",
        timeout=180_000,
    )
    boot_ms = (time.perf_counter() - started) * 1000

    has_ff = page.evaluate("typeof window.__PERSON_LAB__.fastForward === 'function'")
    legacy = False
    ff_started = time.perf_counter()
    if has_ff:
        ff = page.evaluate("(w) => window.__PERSON_LAB__.fastForward(w)", warmup)
    elif page.evaluate("typeof window.__PERSON_LAB__.tick === 'function'"):
        # 旧版：同步 tick 直接把仿真推到高峰（页面会短暂无响应）。
        ff = page.evaluate("(w) => window.__PERSON_LAB__.tick(w, 0.1)", warmup)
        legacy = True
    else:
        # 最旧版：点 480× 按钮，等仿真时钟自然走到高峰。慢，但完全走真实主循环。
        page.evaluate("document.querySelector('button[data-speed=\"480\"]').click()")
        page.wait_for_function(
            "(w) => window.__PERSON_LAB__.getState().simTime >= w",
            arg=warmup, timeout=900_000, polling=1000,
        )
        ff = {"legacy": "clicked 480x and waited", "t": warmup}
        legacy = True
    fast_forward_ms = (time.perf_counter() - ff_started) * 1000
    if legacy:
        # 旧版没有 setPlayback：点 UI 的 480× 档位，再采样真实主循环。
        page.evaluate("document.querySelector('button[data-speed=\"480\"]').click()")
    if page.evaluate("typeof window.__PERSON_LAB__.getSummary === 'function'"):
        at_peak = page.evaluate("() => ({ ...window.__PERSON_LAB__.getSummary(), status: window.__PERSON_LAB__.getPlaybackStatus?.() ?? null })")
    else:
        at_peak = page.evaluate("() => { const s = window.__PERSON_LAB__.getState(); return { simTime: s.simTime, cars: s.cars }; }")
    frames = page.evaluate(RafSampler, {"seconds": seconds, "speed": 480})
    state = None
    if page.evaluate("typeof window.__PERSON_LAB__.getState === 'function'"):
        state = page.evaluate("() => { const s = window.__PERSON_LAB__.getState(); return { simTime: s.simTime, cars: s.cars, drivingStats: s.drivingStats, queues: s.queues }; }")
    return {
        "mode": "page", "n": n, "seed": seed, "backend": backend, "legacy": legacy,
        "bootMs": boot_ms, "fastForwardMs": fast_forward_ms, "fastForward": ff, "atPeak": at_peak,
        "frames": frames, "state": state,
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--mode", choices=["harness", "page", "both"], default="harness")
    ap.add_argument("--n", default="400", help="逗号分隔：400,2000,20000")
    ap.add_argument("--seed", type=int, default=20251209)
    ap.add_argument("--backend", choices=["local", "worker"], default="local")
    ap.add_argument("--warmup", type=float, default=8100, help="推进到该仿真秒（默认 08:15）")
    ap.add_argument("--seconds", type=float, default=8, help="每个场景采样墙钟秒")
    ap.add_argument("--rev", default=None, help="用 git archive 冻结该版本的整棵树")
    ap.add_argument("--snapshot", action="store_true", help="拷贝工作区 index.html+src 后静态服务，避免 HMR 干扰")
    ap.add_argument("--base-url", default=None, help="已有服务地址；省略则内置静态服务")
    ap.add_argument("--root", default=None, help="静态服务目录（默认仓库根）")
    ap.add_argument("--label", default="")
    ap.add_argument("--headed", action="store_true")
    args = ap.parse_args()

    RESULTS.mkdir(exist_ok=True)
    cleanup_root = lambda: None
    if args.base_url:
        base, stop_server = args.base_url.rstrip("/"), lambda: None
        source = {"source": "external", "baseUrl": base}
    else:
        if args.rev:
            root, cleanup_root, source = materialize(args.rev)
        elif args.snapshot:
            root, cleanup_root, source = snapshot_worktree()
        else:
            root, cleanup_root, source = ROOT, lambda: None, {"source": "worktree", "rev": None}
        if args.root:
            root = Path(args.root)
        httpd, base, stop_server = serve(root)

    label = args.label or (source.get("rev", "worktree")[:8] if source.get("rev") else "worktree")
    results = []
    from playwright.sync_api import sync_playwright
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=not args.headed, args=["--no-sandbox", "--disable-dev-shm-usage"])
            for n in [int(x) for x in args.n.split(",")]:
                for mode in (["harness", "page"] if args.mode == "both" else [args.mode]):
                    print(f"== {mode} n={n} ==", flush=True)
                    context = browser.new_context(viewport={"width": 1440, "height": 900}, device_scale_factor=1)
                    page = context.new_page()
                    page.on("console", lambda m: print(f"  [console:{m.type}] {m.text}") if m.type in ("error", "warning") else None)
                    page.on("pageerror", lambda e: print(f"  [pageerror] {e}"))
                    try:
                        if mode == "harness":
                            r = run_harness(page, base, n, args.seed, args.warmup, args.seconds)
                        else:
                            r = run_page(page, base, n, args.seed, args.backend, args.warmup, args.seconds)
                        r["label"] = label
                        results.append(r)
                        if mode == "harness":
                            f = r["frames"]
                            print(f"  init {r['init']['initMs']['total']:.0f}ms  峰值车 {r['peakState']['cars']}  "
                                  f"fps {f['fps']:.1f}  实际倍率 {f['simRate']:.0f}× ({f['achievedPct']:.0f}%)  "
                                  f"workP95 {f['workP95']:.2f}ms  drawP95 {f['drawP95']:.2f}ms  "
                                  f"限流帧 {f['throttledPct']:.0f}%", flush=True)
                        else:
                            f = r["frames"]
                            print(f"  boot {r['bootMs']:.0f}ms  高峰车 {r['atPeak'].get('cars')}  "
                                  f"fps {f['fps']:.1f}  实际倍率 {f['actualSpeed']:.0f}× ({f['achievedPct']:.0f}%)", flush=True)
                    except Exception as e:  # 保留其他场景的结果
                        print(f"  失败：{e}", flush=True)
                        results.append({"mode": mode, "n": n, "error": str(e)})
                    finally:
                        context.close()
            browser.close()
    finally:
        stop_server()
        cleanup_root()

    payload = {
        "label": label,
        "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "source": source,
        "args": vars(args),
        "results": results,
    }
    out = RESULTS / f"browser-{label}.json"
    out.write_text(json.dumps(payload, indent=2, ensure_ascii=False))
    print(f"\n写入 {out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
