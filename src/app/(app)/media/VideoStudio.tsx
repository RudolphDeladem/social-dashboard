"use client";
import { useEffect, useRef, useState, useTransition } from "react";
import { Clapperboard, Loader2, RectangleHorizontal, RectangleVertical, Sparkles, X } from "lucide-react";
import { Card, Notice, cx } from "@/components/ui";
import type { Asset } from "@/components/media";
import { dismissVideo, generateVideo, improveVideoPrompt, refreshVideos, type VideoJob } from "../_actions/video";

export type VideoConfig = { configured: true; provider: string; model: string; durations: number[] } | { configured: false };
type Snapshot = { jobs: VideoJob[]; assets: Asset[] };

const EXAMPLES = [
  "Slow push-in on a steaming latte on a sunlit café counter, morning light, soft jazz in the background",
  "Overhead shot of hands arranging fresh flowers into a bouquet on a wooden table, warm and calm",
  "A trail runner cresting a misty hill at sunrise, tracking shot, wind and footsteps",
];

const elapsed = (from: string | Date) => {
  const s = Math.max(0, Math.round((Date.now() - new Date(from).getTime()) / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
};

/** Describe a clip, optionally let Claude sharpen the prompt, render it with the configured video model, and drop it in the library. */
export function VideoStudio({ config, initial, folderId, remaining, onAssets, onClose }: {
  config: VideoConfig; initial: Snapshot; folderId: string | null; remaining: number | null;
  onAssets: (a: Asset[]) => void; onClose: () => void;
}) {
  const [prompt, setPrompt] = useState("");
  const [aspect, setAspect] = useState<"9:16" | "16:9">("9:16");
  const durations = config.configured ? config.durations : [8];
  const [seconds, setSeconds] = useState(durations.includes(8) ? 8 : durations[0]);
  const [jobs, setJobs] = useState(initial.jobs);
  const [err, setErr] = useState("");
  const [, setTick] = useState(0);
  const [writing, startWrite] = useTransition();
  const [sending, startSend] = useTransition();
  const busy = useRef(false);

  const apply = (s: Snapshot) => { setJobs(s.jobs); if (s.assets.length) onAssets(s.assets); };
  const active = jobs.some((j) => j.status === "queued" || j.status === "running" || j.status === "saving");

  // While something renders, check every 6 seconds. Each check also advances the render server-side.
  useEffect(() => {
    if (!active) return;
    const t = setInterval(async () => {
      setTick((n) => n + 1);
      if (busy.current) return;
      busy.current = true;
      try { const r = await refreshVideos(); if (r.ok) apply(r.data); } finally { busy.current = false; }
    }, 6000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  if (!config.configured) {
    return (
      <Card title="Generate a video" actions={<button className="btn-ghost p-1.5" onClick={onClose} aria-label="Close"><X size={16} /></button>}>
        <Notice tone="warn">Video generation isn&apos;t set up on this server yet. An administrator needs to add a Google Veo (<code>GEMINI_API_KEY</code>) or OpenAI Sora (<code>OPENAI_API_KEY</code>) key.</Notice>
      </Card>
    );
  }

  const improve = () => startWrite(async () => {
    setErr("");
    const r = await improveVideoPrompt({ idea: prompt, aspectRatio: aspect, durationSec: seconds });
    if (r.ok) setPrompt(r.data); else setErr(r.error);
  });
  const submit = () => startSend(async () => {
    setErr("");
    const r = await generateVideo({ prompt, aspectRatio: aspect, durationSec: seconds, folderId });
    if (r.ok) { apply(r.data); setPrompt(""); } else setErr(r.error);
  });

  return (
    <Card title={<span className="flex items-center gap-2"><Clapperboard size={18} /> Generate a video</span>}
      actions={<><span className="muted hidden text-xs sm:inline">{config.provider}{remaining != null && ` · ${remaining} left this month`}</span><button className="btn-ghost p-1.5" onClick={onClose} aria-label="Close"><X size={16} /></button></>}>
      <div className="space-y-4">
        <div>
          <label className="label" htmlFor="video-prompt">Describe the clip</label>
          <textarea id="video-prompt" className="input" rows={4} maxLength={2000} value={prompt} onChange={(e) => setPrompt(e.target.value)}
            placeholder="What happens, where, how the camera moves, the light and the mood. One scene works best." />
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <button type="button" className="btn-secondary py-1.5 text-[13px]" onClick={improve} disabled={writing || prompt.trim().length < 3}>
              {writing ? <Loader2 size={14} className="animate-spin" /> : <Sparkles size={14} />} Write it for me
            </button>
            {!prompt && EXAMPLES.map((e) => <button key={e} type="button" className="chip soft !block max-w-[220px] truncate" onClick={() => setPrompt(e)} title={e}>{e}</button>)}
          </div>
        </div>

        <div className="flex flex-wrap items-end gap-4">
          <div>
            <span className="label">Format</span>
            <div className="flex gap-1 rounded-xl border p-1 line" role="radiogroup" aria-label="Format">
              {([["9:16", "Vertical", RectangleVertical, "Reels, Shorts, TikTok"], ["16:9", "Landscape", RectangleHorizontal, "YouTube, X, LinkedIn"]] as const).map(([v, l, Icon, hint]) => (
                <button key={v} type="button" role="radio" aria-checked={aspect === v} title={hint} className="tab-link" data-active={aspect === v} onClick={() => setAspect(v)}><Icon size={15} /> {l}</button>
              ))}
            </div>
          </div>
          <div>
            <span className="label">Length</span>
            <div className="flex gap-1 rounded-xl border p-1 line" role="radiogroup" aria-label="Length">
              {durations.map((d) => <button key={d} type="button" role="radio" aria-checked={seconds === d} className="tab-link" data-active={seconds === d} onClick={() => setSeconds(d)}>{d}s</button>)}
            </div>
          </div>
          <button className="btn-primary ml-auto" onClick={submit} disabled={sending || prompt.trim().length < 10 || remaining === 0}>
            {sending ? <Loader2 size={15} className="animate-spin" /> : <Clapperboard size={15} />} Generate video
          </button>
        </div>
        {remaining === 0 && <Notice tone="warn">You&apos;ve used this month&apos;s AI videos. Upgrade in Billing for more.</Notice>}
        {err && <Notice tone="error">{err}</Notice>}

        {jobs.length > 0 && (
          <ul className="space-y-2" aria-live="polite">
            {jobs.map((j) => {
              const running = j.status === "queued" || j.status === "running" || j.status === "saving";
              return (
                <li key={j.id} className="soft flex items-start gap-3 rounded-xl px-3 py-2.5">
                  <span className={cx("mt-0.5 grid h-7 w-7 shrink-0 place-items-center rounded-lg text-[10px] font-semibold", j.status === "failed" ? "bg-red-50 text-red-600 dark:bg-red-500/15 dark:text-red-300" : "bg-[var(--accent-soft)] text-[var(--accent)]")}>
                    {running ? <Loader2 size={14} className="animate-spin" /> : j.aspectRatio === "9:16" ? <RectangleVertical size={14} /> : <RectangleHorizontal size={14} />}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="line-clamp-2 text-[13px]">{j.prompt}</div>
                    <div suppressHydrationWarning className={cx("mt-0.5 text-xs", j.status === "failed" ? "text-red-600 dark:text-red-400" : "muted")}>
                      {j.status === "failed" ? j.error
                        : j.status === "succeeded" ? `Ready · ${j.durationSec}s ${j.aspectRatio} · saved to the library`
                        : j.status === "saving" ? "Saving to the library…"
                        : `Rendering ${j.durationSec}s ${j.aspectRatio} · ${elapsed(j.createdAt)} (usually 1–5 minutes)`}
                    </div>
                  </div>
                  {!running && <button className="btn-ghost p-1" aria-label="Dismiss" onClick={async () => { const r = await dismissVideo(j.id); if (r.ok) apply(r.data); }}><X size={14} /></button>}
                </li>
              );
            })}
          </ul>
        )}
        <p className="muted text-xs">You can leave this page: renders keep going and you&apos;ll get a notification when each one is ready. Videos are tagged <span className="font-medium">ai-generated</span> and the prompt is saved as alt text. Some networks ask you to label AI-generated content when you post it.</p>
      </div>
    </Card>
  );
}
