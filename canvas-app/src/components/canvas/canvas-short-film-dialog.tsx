import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Button, Input, InputNumber, Modal, Segmented, Select, Switch } from "antd";
import { GripVertical, Layers, Music2, Pause, Play, Type, ZoomIn } from "lucide-react";
import { useTranslation } from "react-i18next";
import "./canvas-short-film-dialog.css";

// 合成短片 v8 · 精简剪辑工作区：左侧=预览（字幕可直接拖动定位）+ 多轨时间线（片段/字幕/音频+刻度+播放头）；右侧=样式。
// 功能/合成/dryrun 不变；单一淡紫强调、克制；85vh 限高、正文内部滚动、footer 吸底。

export type ShortFilmItem = { id: string; title: string; content: string };
export type ShortFilmAudioItem = { id: string; title: string; url?: string };
export type ShortFilmOptions = {
    mode: "slideshow" | "ai";
    dryrun: boolean;
    orderedIds: string[];
    seconds: number;
    transition: "fade" | "slide" | "wipe" | "none";
    motion: "in" | "out" | "left" | "right";
    ratio: "16:9" | "9:16" | "1:1";
    title: string;
    subtitle: string;
    subtitleStyle: { size: number; color: string; stroke: number; position: "top" | "center" | "bottom"; x?: number; y?: number };
    musicNodeId: string;
    durations: number[];
};

const MAX_IMAGES = 12;
const DEFAULT_SECONDS = 3;
const AI_SEGMENT_SECONDS = 3;
const AI_PER_SEGMENT_YUAN = 0.27;
const OUT_W = 1280;
const TITLE_PX_OUT = 46;
// 常用字幕色（≥10）+ 支持自定义取色；颜色值直接用 hex，预览与 ffmpeg drawtext 同值。
const COLOR_PALETTE = ["#ffffff", "#000000", "#facc15", "#ef4444", "#f97316", "#22c55e", "#06b6d4", "#3b82f6", "#a855f7", "#ec4899"];
const TRANS_SYMBOL: Record<ShortFilmOptions["transition"], string> = { fade: "叠", slide: "移", wipe: "擦", none: "切" };

// 外描边：多个方向的 text-shadow 叠加，把描边画在字形外侧（不吃字形），与 ffmpeg drawtext borderw 的向外描边一致。
function outerStrokeShadow(radiusPx: number): string {
    if (!Number.isFinite(radiusPx) || radiusPx <= 0) return "none";
    const steps = 24;
    const list: string[] = [];
    for (let i = 0; i < steps; i += 1) {
        const angle = (i / steps) * Math.PI * 2;
        const dx = (Math.cos(angle) * radiusPx).toFixed(2);
        const dy = (Math.sin(angle) * radiusPx).toFixed(2);
        list.push(`${dx}px ${dy}px 0 rgba(0,0,0,0.85)`);
    }
    return list.join(", ");
}

export function CanvasShortFilmDialog({
    open, images, audioNodes, onClose, onConfirm, busy, progress,
}: {
    open: boolean;
    images: ShortFilmItem[];
    audioNodes: ShortFilmAudioItem[];
    onClose: () => void;
    onConfirm: (opts: ShortFilmOptions) => void;
    busy?: boolean;
    progress?: string;
}) {
    const { t } = useTranslation();
    const [mode, setMode] = useState<"slideshow" | "ai">("slideshow");
    const [dryrun, setDryrun] = useState(true);
    const [order, setOrder] = useState<string[]>([]);
    const [durations, setDurations] = useState<number[]>([]);
    const [transition, setTransition] = useState<ShortFilmOptions["transition"]>("fade");
    const [motion, setMotion] = useState<ShortFilmOptions["motion"]>("in");
    const [ratio, setRatio] = useState<ShortFilmOptions["ratio"]>("16:9");
    const [title, setTitle] = useState("");
    const [subtitle, setSubtitle] = useState("");
    const [subSize, setSubSize] = useState(30);
    const [subColor, setSubColor] = useState("#ffffff");
    const [subStroke, setSubStroke] = useState(4);
    const [subX, setSubX] = useState(0.5);
    const [subY, setSubY] = useState(0.88);
    const [musicNodeId, setMusicNodeId] = useState("");
    const [playing, setPlaying] = useState(false);
    const [previewIdx, setPreviewIdx] = useState(0);
    const [playProgress, setPlayProgress] = useState(0);
    const [editingSub, setEditingSub] = useState(false);
    const [trackEdit, setTrackEdit] = useState<number | null>(null);
    const subStartRef = useRef<{ x: number; y: number; moved: boolean } | null>(null);
    const [previewW, setPreviewW] = useState(640);
    const [viewportH, setViewportH] = useState(800);
    const dragFrom = useRef<number | null>(null);
    const previewRef = useRef<HTMLDivElement | null>(null);
    const previewBoxRef = useRef<HTMLDivElement | null>(null);
    const segTrackRef = useRef<HTMLDivElement | null>(null);

    const imageKey = images.map((item) => item.id).join(",");
    useEffect(() => {
        if (!open) return;
        setOrder(images.map((item) => item.id));
        setDurations(images.map(() => DEFAULT_SECONDS));
        setTitle("");
        setSubtitle("");
        setMusicNodeId("");
        setSubX(0.5);
        setSubY(0.88);
        setPreviewIdx(0);
        setPlaying(false);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [open, imageKey]);

    useEffect(() => {
        if (!open) return;
        const el = previewRef.current;
        if (!el) return;
        const ro = new ResizeObserver(() => setPreviewW(el.clientWidth || 640));
        ro.observe(el);
        setPreviewW(el.clientWidth || 640);
        return () => ro.disconnect();
    }, [open, ratio]);
    useEffect(() => {
        if (!open) return;
        const onResize = () => setViewportH(window.innerHeight || 800);
        onResize();
        window.addEventListener("resize", onResize);
        return () => window.removeEventListener("resize", onResize);
    }, [open]);

    const byId = useMemo(() => new Map(images.map((item) => [item.id, item])), [images]);
    const ordered = order.map((id) => byId.get(id)).filter(Boolean) as ShortFilmItem[];
    const tooFew = images.length < 2;
    const tooMany = images.length > MAX_IMAGES;
    // 每段时长：AI 模式固定 3s；幻灯片模式在片段轨拖右边缘调（2–8s）。
    const segOf = (i: number) => (mode === "ai" ? AI_SEGMENT_SECONDS : (durations[i] ?? DEFAULT_SECONDS));
    const totalSeconds = ordered.reduce((sum, _item, i) => sum + segOf(i), 0);
    const aiCost = ordered.length * AI_PER_SEGMENT_YUAN;

    useEffect(() => {
        if (!playing || ordered.length === 0) return;
        const t = setTimeout(() => setPreviewIdx((i) => (i + 1) % ordered.length), Math.max(1, segOf(previewIdx)) * 1000);
        return () => clearTimeout(t);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [playing, previewIdx, ordered.length, durations, mode]);
    useEffect(() => { if (previewIdx >= ordered.length) setPreviewIdx(0); }, [ordered.length, previewIdx]);
    useEffect(() => {
        if (!playing) { setPlayProgress(0); return; }
        const start = performance.now();
        const iv = setInterval(() => setPlayProgress(Math.min(1, (performance.now() - start) / 1000 / Math.max(1, segOf(previewIdx)))), 80);
        return () => clearInterval(iv);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [playing, previewIdx, durations, mode]);

    const current = ordered[previewIdx] || ordered[0];
    const aspectNum = ratio === "9:16" ? 9 / 16 : ratio === "1:1" ? 1 : 16 / 9;
    const maxPreviewH = Math.max(150, viewportH * 0.38);
    const pvH = Math.min(previewW / aspectNum, maxPreviewH);
    const pvW = pvH * aspectNum;
    // 与后端 drawtext 同基准：成片输出宽（16:9=1280 / 9:16=720 / 1:1=960）；预览按 pvW 等比换算，保证字号/描边所见即所得。
    const outputWidth = ratio === "9:16" ? 720 : ratio === "1:1" ? 960 : 1280;
    const scale = pvW / outputWidth;
    const subPx = Math.max(8, subSize * scale);
    const subStrokePx = subStroke * scale;
    const overallFrac = totalSeconds > 0 ? Math.min(1, (ordered.slice(0, previewIdx).reduce((s, _it, i) => s + segOf(i), 0) + segOf(previewIdx) * playProgress) / totalSeconds) : 0;
    const thumbA = ordered[0]?.content || "";
    const thumbB = ordered[1]?.content || ordered[0]?.content || "";
    const musicTitle = audioNodes.find((a) => a.id === musicNodeId)?.title || "";

    const moveTo = (from: number, to: number) => {
        if (from === to) return;
        setOrder((prev) => { const next = [...prev]; const [m] = next.splice(from, 1); next.splice(to, 0, m); return next; });
        setDurations((prev) => { if (prev.length <= Math.max(from, to)) return prev; const n = [...prev]; const [m] = n.splice(from, 1); n.splice(to, 0, m); return n; });
    };
    // 片段轨右边缘拖拽 = 调该段时长（trim，2–8s），总时长/预览实时更新。
    const startResize = (e: React.PointerEvent, index: number) => {
        if (mode === "ai") return;
        e.preventDefault();
        e.stopPropagation();
        const body = segTrackRef.current;
        if (!body) return;
        const width = body.getBoundingClientRect().width;
        const total = ordered.reduce((s, _it, i) => s + segOf(i), 0) || 1;
        const pxPerSec = width / total;
        const startX = e.clientX;
        const startDur = segOf(index);
        const move = (ev: PointerEvent) => {
            const d = Math.min(8, Math.max(2, startDur + (ev.clientX - startX) / pxPerSec));
            setDurations((prev) => { const n = [...prev]; while (n.length < ordered.length) n.push(DEFAULT_SECONDS); n[index] = Math.round(d * 10) / 10; return n; });
        };
        const up = () => { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); };
        window.addEventListener("pointermove", move);
        window.addEventListener("pointerup", up);
    };
    // 字幕在预览上拖动 = 改位置（归一化中心坐标 0~1，写进提交参数，后端 drawtext 按它定位）。
    const startSubDrag = (e: React.PointerEvent) => {
        if (editingSub) return;
        e.preventDefault();
        const box = previewBoxRef.current;
        if (!box) return;
        subStartRef.current = { x: e.clientX, y: e.clientY, moved: false };
        const move = (ev: PointerEvent) => {
            const st = subStartRef.current;
            if (!st) return;
            if (!st.moved && Math.abs(ev.clientX - st.x) + Math.abs(ev.clientY - st.y) > 3) st.moved = true;
            if (!st.moved) return;
            const r = box.getBoundingClientRect();
            setSubX(Math.min(0.95, Math.max(0.05, (ev.clientX - r.left) / r.width)));
            setSubY(Math.min(0.95, Math.max(0.05, (ev.clientY - r.top) / r.height)));
        };
        const up = () => { subStartRef.current = null; window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); };
        window.addEventListener("pointermove", move);
        window.addEventListener("pointerup", up);
    };
    const seekFromClientX = (clientX: number) => {
        const el = segTrackRef.current;
        if (!el || ordered.length === 0) return;
        const r = el.getBoundingClientRect();
        const f = Math.min(0.999, Math.max(0, (clientX - r.left) / r.width));
        const n = ordered.length;
        const idx = Math.min(n - 1, Math.floor(f * n));
        setPreviewIdx(idx);
        setPlayProgress(f * n - idx);
    };
    const startPlayheadDrag = (e: React.PointerEvent) => {
        e.preventDefault();
        seekFromClientX(e.clientX);
        const move = (ev: PointerEvent) => seekFromClientX(ev.clientX);
        const up = () => { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); };
        window.addEventListener("pointermove", move);
        window.addEventListener("pointerup", up);
    };
    const applyPosPreset = (p: "top" | "center" | "bottom") => { setSubX(0.5); setSubY(p === "top" ? 0.12 : p === "center" ? 0.5 : 0.88); };

    const submit = () => onConfirm({
        mode, dryrun,
        orderedIds: ordered.map((item) => item.id),
        seconds: segOf(0),
        durations: ordered.map((_, i) => segOf(i)),
        transition, motion, ratio,
        title: "", subtitle: subtitle.trim(),
        subtitleStyle: { size: subSize, color: subColor, stroke: subStroke, position: subY < 0.3 ? "top" : subY > 0.7 ? "bottom" : "center", x: subX, y: subY },
        musicNodeId,
    });

    const nSeg = Math.max(1, ordered.length);
    return (
        <Modal open={open} onCancel={busy ? undefined : onClose} footer={null} width={1160} centered destroyOnHidden wrapClassName="sf-modal">
            <style>{`
              @keyframes sfKenIn { from{transform:scale(1)} to{transform:scale(1.09)} }
              @keyframes sfKenOut { from{transform:scale(1.09)} to{transform:scale(1)} }
              @keyframes sfPanL { from{transform:scale(1.08) translateX(3%)} to{transform:scale(1.08) translateX(-3%)} }
              @keyframes sfPanR { from{transform:scale(1.08) translateX(-3%)} to{transform:scale(1.08) translateX(3%)} }
            `}</style>
            <div className="sf-dialog">
                <div className="sf-header">
                    <div className="sf-title">{t("canvas.shortFilm.title")}</div>
                    <Segmented value={mode} onChange={(v) => setMode(v as "slideshow" | "ai")} options={[{ value: "slideshow", label: t("canvas.shortFilm.modeSlideshow") }, { value: "ai", label: t("canvas.shortFilm.modeAi") }]} />
                    <div className="sf-total">{t("canvas.shortFilm.totalHint", { n: ordered.length, s: totalSeconds })}</div>
                </div>

                <div className="sf-scroll">
                    {mode === "ai" ? (
                        <div className="sf-ai-banner">
                            <span>{t("canvas.shortFilm.aiModel")}: <b style={{ color: "var(--accent)" }}>h3_video</b> · {t("canvas.shortFilm.aiFixed")}</span>
                            <span style={{ flex: 1 }} />
                            <span style={{ color: "var(--muted)", fontSize: 12 }}>{t("canvas.shortFilm.dryrun")}</span>
                            <Switch checked={dryrun} onChange={setDryrun} />
                            {!dryrun ? <span className="sf-warn" style={{ fontSize: 12 }}>{t("canvas.shortFilm.costShort", { total: aiCost.toFixed(2) })}</span> : null}
                        </div>
                    ) : null}

                    <div className="sf-body">
                        {/* 左：预览 + 多轨时间线（一个工作区面板） */}
                        <div className="sf-stagepanel" style={{ flex: 1.6 }}>
                            <div ref={previewRef} style={{ width: "100%" }}>
                                <div className="sf-preview" ref={previewBoxRef} style={{ width: pvW, height: pvH, margin: "0 auto" }}>
                                    {current ? <img key={`${current.id}-${previewIdx}`} src={current.content} alt="" style={{ animation: playing ? `${motion === "out" ? "sfKenOut" : motion === "left" ? "sfPanL" : motion === "right" ? "sfPanR" : "sfKenIn"} ${Math.max(1, segOf(previewIdx))}s linear forwards` : "none" }} /> : null}
                                    {editingSub ? (
                                        <div className="sf-sub-overlay editing" style={{ left: `${subX * 100}%`, top: `${subY * 100}%` }}>
                                            <input
                                                autoFocus
                                                defaultValue={subtitle}
                                                size={Math.max(6, subtitle.length + 2)}
                                                onBlur={(e) => { setSubtitle(e.target.value); setEditingSub(false); }}
                                                onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }}
                                                style={{ background: "rgba(0,0,0,0.6)", color: subColor, border: "1px solid var(--accent)", borderRadius: 4, fontSize: subPx, fontWeight: 600, padding: "2px 6px", outline: "none", textAlign: "center" }}
                                            />
                                        </div>
                                    ) : subtitle ? (
                                        <div className="sf-sub-overlay" style={{ left: `${subX * 100}%`, top: `${subY * 100}%`, fontSize: subPx, color: subColor, fontWeight: 600, textShadow: outerStrokeShadow(subStrokePx) }} onPointerDown={startSubDrag} onDoubleClick={() => setEditingSub(true)}>
                                            {subtitle}
                                        </div>
                                    ) : null}
                                    <button type="button" className="sf-playbtn" onClick={() => setPlaying((v) => !v)} aria-label={playing ? t("canvas.shortFilm.pause") : t("canvas.shortFilm.play")}>
                                        {playing ? <Pause size={15} /> : <Play size={15} />}
                                    </button>
                                    <div className="sf-segindex">{ordered.length ? `${previewIdx + 1}/${ordered.length}` : ""}</div>
                                </div>
                            </div>

                            {/* 多轨时间线 */}
                            <div className="sf-timeline">
                                <div className="sf-ruler" style={{ marginLeft: 54 }} onPointerDown={startPlayheadDrag}>
                                    {Array.from({ length: nSeg + 1 }).map((_, i) => (
                                        <span key={i} className="sf-tick" style={{ left: `${(i / nSeg) * 100}%` }} />
                                    ))}
                                    {Array.from({ length: nSeg }).map((_, i) => (
                                        <span key={`l${i}`} className="sf-ticklabel" style={{ left: `${(i / nSeg) * 100}%`, paddingLeft: 2 }}>{i + 1}</span>
                                    ))}
                                    <div className="sf-playhead" style={{ left: `${overallFrac * 100}%` }} />
                                </div>
                                {/* 片段轨 */}
                                <div className="sf-track">
                                    <span className="sf-track-label">{t("canvas.shortFilm.trackClip")}</span>
                                    <div className="sf-track-body" ref={segTrackRef}>
                                        {ordered.map((item, index) => (
                                            <div key={item.id} className={`sf-segblock${previewIdx === index ? " active" : ""}`} style={{ flexGrow: segOf(index), flexBasis: 0 }} draggable onDragStart={() => { dragFrom.current = index; }} onDragOver={(e) => { if (dragFrom.current !== null) e.preventDefault(); }} onDrop={() => { if (dragFrom.current !== null) moveTo(dragFrom.current, index); dragFrom.current = null; }} onDragEnd={() => { dragFrom.current = null; }} onClick={() => setPreviewIdx(index)}>
                                                <img src={item.content} alt="" />
                                                <span className="sf-tag">{index + 1}·{segOf(index)}s</span>
                                                {index < ordered.length - 1 ? <span className="sf-tmark" title={t("canvas.shortFilm.transition")}>{TRANS_SYMBOL[transition]}</span> : null}
                                                {mode === "slideshow" ? <span className="sf-resize" onPointerDown={(e) => startResize(e, index)} onMouseDown={(e) => e.stopPropagation()} /> : null}
                                            </div>
                                        ))}
                                    </div>
                                </div>
                                {/* 字幕轨 */}
                                <div className="sf-track">
                                    <span className="sf-track-label">{t("canvas.shortFilm.trackSubtitle")}</span>
                                    <div className="sf-track-body">
                                        {ordered.map((item, index) => (
                                            trackEdit === index ? (
                                                <div key={item.id} className="sf-subblock active">
                                                    <input autoFocus defaultValue={subtitle} onBlur={(e) => { setSubtitle(e.target.value); setTrackEdit(null); }} onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }} style={{ width: "100%", background: "transparent", border: "none", outline: "none", color: "var(--fg)", fontSize: 10, textAlign: "center" }} />
                                                </div>
                                            ) : (
                                                <div key={item.id} className={`sf-subblock${subtitle ? "" : " empty"}${previewIdx === index ? " active" : ""}`} onClick={() => setPreviewIdx(index)} onDoubleClick={() => setTrackEdit(index)}>
                                                    {subtitle}
                                                </div>
                                            )
                                        ))}
                                    </div>
                                </div>
                                {/* 音频轨 */}
                                <div className="sf-track">
                                    <span className="sf-track-label">{t("canvas.shortFilm.trackAudio")}</span>
                                    <div className="sf-track-body">
                                        {musicNodeId ? <div className="sf-audiobar">♪ {musicTitle || t("canvas.shortFilm.music")}</div> : <div className="sf-audioempty">{t("canvas.shortFilm.musicNone")}</div>}
                                    </div>
                                </div>
                            </div>
                        </div>

                        {/* 右：样式 */}
                        <div className="sf-side" style={{ flex: 0.9 }}>
                            <div className="sf-group">
                                <div className="sf-group-label"><Layers size={13} />{t("canvas.shortFilm.transition")}</div>
                                <div className="sf-grid4">
                                    <TransOpt active={transition === "fade"} value="fade" label={t("canvas.shortFilm.transitionFade")} onClick={() => setTransition("fade")} imgA={thumbA} imgB={thumbB} />
                                    <TransOpt active={transition === "slide"} value="slide" label={t("canvas.shortFilm.transitionSlide")} onClick={() => setTransition("slide")} imgA={thumbA} imgB={thumbB} />
                                    <TransOpt active={transition === "wipe"} value="wipe" label={t("canvas.shortFilm.transitionWipe")} onClick={() => setTransition("wipe")} imgA={thumbA} imgB={thumbB} />
                                    <TransOpt active={transition === "none"} value="none" label={t("canvas.shortFilm.transitionNone")} onClick={() => setTransition("none")} imgA={thumbA} imgB={thumbB} />
                                </div>
                            </div>
                            <div className="sf-group">
                                <div className="sf-group-label"><ZoomIn size={13} />{t("canvas.shortFilm.motion")}</div>
                                <div className="sf-grid4">
                                    <MotionOpt active={motion === "in"} value="in" label={t("canvas.shortFilm.motionIn")} onClick={() => setMotion("in")} img={thumbA} />
                                    <MotionOpt active={motion === "out"} value="out" label={t("canvas.shortFilm.motionOut")} onClick={() => setMotion("out")} img={thumbA} />
                                    <MotionOpt active={motion === "left"} value="left" label={t("canvas.shortFilm.motionLeft")} onClick={() => setMotion("left")} img={thumbA} />
                                    <MotionOpt active={motion === "right"} value="right" label={t("canvas.shortFilm.motionRight")} onClick={() => setMotion("right")} img={thumbA} />
                                </div>
                            </div>
                            <div className="sf-group">
                                <div className="sf-group-label"><SquareIcon />{t("canvas.shortFilm.ratio")}</div>
                                <div className="sf-ratio">
                                    {(["16:9", "9:16", "1:1"] as const).map((r) => (
                                        <button key={r} type="button" className={ratio === r ? "active" : ""} onClick={() => setRatio(r)}>
                                            <span className="sf-rect" style={{ width: r === "9:16" ? 10 : r === "1:1" ? 16 : 24, height: r === "16:9" ? 14 : r === "9:16" ? 18 : 16 }} />
                                            <span>{r}</span>
                                        </button>
                                    ))}
                                </div>
                            </div>
                            <div className="sf-group">
                                <div className="sf-group-label"><Type size={13} />{t("canvas.shortFilm.subtitleStyle")}</div>
                                <div className="sf-row">
                                    <span className="sf-field-label">{t("canvas.shortFilm.sizeLabel")}</span>
                                    <InputNumber min={12} max={72} value={subSize} onChange={(v) => setSubSize(Number(v) || 30)} style={{ width: 70 }} addonAfter="px" />
                                    <span className="sf-field-label">{t("canvas.shortFilm.stroke")}</span>
                                    <InputNumber min={0} max={12} value={subStroke} onChange={(v) => setSubStroke(Number(v) || 0)} style={{ width: 62 }} />
                                </div>
                                <div className="sf-swatches">
                                    {COLOR_PALETTE.map((c) => <button key={c} type="button" className={`sf-swatch${subColor.toLowerCase() === c ? " active" : ""}`} style={{ background: c }} onClick={() => setSubColor(c)} aria-label={c} />)}
                                    <label title={t("canvas.shortFilm.customColor")} style={{ width: 22, height: 22, borderRadius: 11, overflow: "hidden", border: "1px solid var(--border-strong)", display: "inline-block", cursor: "pointer", background: "conic-gradient(#f00,#ff0,#0f0,#0ff,#00f,#f0f,#f00)" }}>
                                        <input type="color" value={subColor} onChange={(e) => setSubColor(e.target.value)} style={{ width: "160%", height: "160%", margin: "-30%", padding: 0, border: "none", background: "transparent", cursor: "pointer", opacity: 0 }} />
                                    </label>
                                </div>
                                <div className="sf-grid4">
                                    {(["top", "center", "bottom"] as const).map((p) => (
                                        <button key={p} type="button" className="sf-opt" onClick={() => applyPosPreset(p)}>
                                            <span style={{ fontSize: 13 }}>{p === "top" ? "⤒" : p === "center" ? "≡" : "⤓"}</span>
                                            <span>{p === "top" ? t("canvas.shortFilm.posTop") : p === "center" ? t("canvas.shortFilm.posCenter") : t("canvas.shortFilm.posBottom")}</span>
                                        </button>
                                    ))}
                                </div>
                            </div>
                            <div className="sf-group">
                                <div className="sf-group-label"><Music2 size={13} />{t("canvas.shortFilm.music")}</div>
                                <Select value={musicNodeId} onChange={setMusicNodeId} style={{ width: "100%" }} options={[{ value: "", label: t("canvas.shortFilm.musicNone") }, ...audioNodes.map((a) => ({ value: a.id, label: a.title }))]} />
                            </div>
                        </div>
                    </div>
                </div>

                <div className="sf-footer">
                    <div className="sf-cost">
                        {tooFew ? <span className="sf-warn">{t("canvas.shortFilm.minWarn")}</span>
                            : tooMany ? <span className="sf-warn">{t("canvas.shortFilm.maxWarn")}</span>
                            : mode === "ai" ? (dryrun ? t("canvas.shortFilm.dryrunHint") : t("canvas.shortFilm.costLabel", { n: ordered.length, per: AI_PER_SEGMENT_YUAN.toFixed(2), total: aiCost.toFixed(2) })) : t("canvas.shortFilm.totalHint", { n: ordered.length, s: totalSeconds })}
                        {busy && progress ? <span style={{ marginLeft: 10 }}>{progress}</span> : null}
                    </div>
                    <Button className="sf-btn-ghost" onClick={onClose} disabled={busy}>{t("common.cancel")}</Button>
                    <Button className="sf-btn-primary" loading={busy} disabled={tooFew || tooMany} onClick={submit}>
                        {busy ? (progress || t("canvas.shortFilm.working")) : (mode === "ai" ? `${t("canvas.shortFilm.generate")} · ¥${aiCost.toFixed(2)}` : t("canvas.shortFilm.generate"))}
                    </Button>
                </div>
            </div>
        </Modal>
    );
}

function TransOpt({ active, value, label, onClick, imgA, imgB }: { active: boolean; value: string; label: string; onClick: () => void; imgA: string; imgB: string }) {
    return (
        <button type="button" className={`sf-vcard${active ? " active" : ""}`} onClick={onClick}>
            <span className={`sf-tdemo tf-${value}`}>{imgA ? <img src={imgA} alt="" /> : null}{imgB ? <img className="sf-b" src={imgB} alt="" /> : null}</span>
            <span>{label}</span>
        </button>
    );
}
function MotionOpt({ active, value, label, onClick, img }: { active: boolean; value: string; label: string; onClick: () => void; img: string }) {
    return (
        <button type="button" className={`sf-vcard${active ? " active" : ""}`} onClick={onClick}>
            <span className={`sf-mdemo mv-${value}`}>{img ? <img src={img} alt="" /> : null}</span>
            <span>{label}</span>
        </button>
    );
}
function SquareIcon() {
    return <span style={{ display: "inline-block", width: 11, height: 11, border: "2px solid currentColor", borderRadius: 2 }} />;
}
