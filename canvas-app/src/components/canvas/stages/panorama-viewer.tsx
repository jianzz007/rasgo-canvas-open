import { useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { useTranslation } from "react-i18next";

import { createRenderScheduler, observeStageSize, useStableRef } from "./stage-common";

/**
 * 全景图的球面/柱面查看器（Toonflow imagePanoramaPreview 的精简版）：
 * 拖动旋转视角、滚轮/加减键缩放视野、Home 重置、参考线开关、16:9 取景截图（回调交给上层落图片节点）。
 * 校正面板（镜头畸变/透视水平）有意未搬——那是修图工具范畴，先保证「生成后能转着看 + 截图落画布」闭环。
 */
export type PanoramaViewerProps = {
    src: string;
    mode: "sphere" | "cylinder";
    onCapture?: (blob: Blob) => void;
};

export function PanoramaViewer({ src, mode, onCapture }: PanoramaViewerProps) {
    const { t } = useTranslation();
    const viewportRef = useRef<HTMLDivElement | null>(null);
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const [unavailable, setUnavailable] = useState(false);
    const [loading, setLoading] = useState(Boolean(src));
    const [failed, setFailed] = useState(false);
    const [ready, setReady] = useState(false);
    const [showGrid, setShowGrid] = useState(false);
    const [yawLabel, setYawLabel] = useState(0);
    const [pitchLabel, setPitchLabel] = useState(0);
    const [fovLabel, setFovLabel] = useState(75);
    const [capturing, setCapturing] = useState(false);

    const propsRef = useStableRef({ src, mode, onCapture });
    const invalidateRef = useRef<(() => void) | null>(null);
    const reloadRef = useRef<(() => void) | null>(null);
    const resetRef = useRef<(() => void) | null>(null);
    const captureRef = useRef<(() => Promise<void>) | null>(null);
    const gridRef = useRef<((enabled: boolean) => void) | null>(null);

    useEffect(() => {
        const viewport = viewportRef.current;
        const canvas = canvasRef.current;
        if (!viewport || !canvas) return;
        let unavailableLocal = false;

        const scene = new THREE.Scene();
        const camera = new THREE.PerspectiveCamera(75, 1, 0.05, 1100);
        const state = { yaw: 0, pitch: 0, fov: 75 };
        const HOME = { yaw: 0, pitch: 0, fov: 75 };
        const MIN_FOV = 30;
        const MAX_FOV = 100;
        let mesh: THREE.Mesh | undefined;
        let texture: THREE.Texture | undefined;
        let renderer: THREE.WebGLRenderer | undefined;
        let disposed = false;

        const applyCamera = () => {
            camera.fov = state.fov;
            camera.rotation.order = "YXZ";
            camera.rotation.set(THREE.MathUtils.degToRad(state.pitch), THREE.MathUtils.degToRad(state.yaw), 0);
            camera.updateProjectionMatrix();
        };

        const render = () => {
            if (!renderer || unavailableLocal || disposed) return;
            const width = viewport.clientWidth;
            const height = viewport.clientHeight;
            if (!width || !height) return;
            const pixelRatio = Math.min(window.devicePixelRatio || 1, 2);
            if (renderer.getPixelRatio() !== pixelRatio) renderer.setPixelRatio(pixelRatio);
            const size = renderer.getSize(new THREE.Vector2());
            if (size.x !== width || size.y !== height) renderer.setSize(width, height, false);
            applyCamera();
            setYawLabel(((Math.round(state.yaw) % 360) + 360) % 360);
            setPitchLabel(Math.round(state.pitch));
            setFovLabel(Math.round(state.fov));
            renderer.render(scene, camera);
        };
        const scheduleRender = createRenderScheduler(render);
        invalidateRef.current = scheduleRender;
        resetRef.current = () => {
            state.yaw = HOME.yaw;
            state.pitch = HOME.pitch;
            state.fov = HOME.fov;
            scheduleRender();
        };
        gridRef.current = () => scheduleRender();

        const loadImage = () => {
            const src = propsRef.current.src;
            if (mesh) {
                scene.remove(mesh);
                mesh.geometry.dispose();
                mesh = undefined;
            }
            texture?.dispose();
            texture = undefined;
            setReady(false);
            setFailed(false);
            setLoading(Boolean(src));
            scheduleRender();
            if (!src) return;
            new THREE.TextureLoader().load(
                src,
                (loaded) => {
                    if (disposed) {
                        loaded.dispose();
                        return;
                    }
                    texture = loaded;
                    loaded.colorSpace = THREE.SRGBColorSpace;
                    const geometry =
                        propsRef.current.mode === "sphere"
                            ? new THREE.SphereGeometry(50, 96, 64)
                            : new THREE.CylinderGeometry(50, 50, 100, 96, 1, true);
                    const material = new THREE.MeshBasicMaterial({ map: loaded, side: THREE.BackSide, toneMapped: false });
                    mesh = new THREE.Mesh(geometry, material);
                    if (propsRef.current.mode === "sphere") mesh.scale.x = -1; // 球内壁镜像翻转回正确方向
                    scene.add(mesh);
                    setLoading(false);
                    setReady(true);
                    scheduleRender();
                },
                undefined,
                () => {
                    if (disposed) return;
                    setLoading(false);
                    setFailed(true);
                },
            );
        };
        reloadRef.current = loadImage;

        try {
            renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true });
            renderer.outputColorSpace = THREE.SRGBColorSpace;
        } catch {
            unavailableLocal = true;
            setUnavailable(true);
        }

        const stopObserving = observeStageSize(viewport, scheduleRender);
        loadImage();

        // 拖动旋转 / 滚轮缩放 / 键盘（挂 React 层的 pointer 事件在 JSX 上；滚轮与键盘在此挂窗口级）。
        let drag: { pointerId: number; x: number; y: number; yaw: number; pitch: number } | null = null;
        const onPointerDown = (event: PointerEvent) => {
            if (event.button !== 0) return;
            drag = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, yaw: state.yaw, pitch: state.pitch };
        };
        const onPointerMove = (event: PointerEvent) => {
            if (!drag || drag.pointerId !== event.pointerId) return;
            const rect = viewport.getBoundingClientRect();
            const scale = 180 / Math.max(rect.height, 1) / (state.fov / 75);
            state.yaw = drag.yaw - (event.clientX - drag.x) * 0.12 * scale;
            state.pitch = THREE.MathUtils.clamp(drag.pitch + (event.clientY - drag.y) * 0.1 * scale, -89, 89);
            scheduleRender();
        };
        const onPointerUp = (event: PointerEvent) => {
            if (drag?.pointerId === event.pointerId) drag = null;
        };
        const onWheel = (event: WheelEvent) => {
            event.preventDefault();
            state.fov = THREE.MathUtils.clamp(state.fov + Math.sign(event.deltaY) * 4, MIN_FOV, MAX_FOV);
            scheduleRender();
        };
        const onKeyDown = (event: KeyboardEvent) => {
            const target = event.target as HTMLElement | null;
            if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA")) return;
            const step = event.shiftKey ? 1 : 5;
            if (event.key === "ArrowLeft") state.yaw += step;
            else if (event.key === "ArrowRight") state.yaw -= step;
            else if (event.key === "ArrowUp") state.pitch = THREE.MathUtils.clamp(state.pitch + step, -89, 89);
            else if (event.key === "ArrowDown") state.pitch = THREE.MathUtils.clamp(state.pitch - step, -89, 89);
            else if (event.key === "+" || event.key === "=") state.fov = THREE.MathUtils.clamp(state.fov - 3, MIN_FOV, MAX_FOV);
            else if (event.key === "-") state.fov = THREE.MathUtils.clamp(state.fov + 3, MIN_FOV, MAX_FOV);
            else if (event.key === "Home") {
                state.yaw = HOME.yaw;
                state.pitch = HOME.pitch;
                state.fov = HOME.fov;
            } else return;
            event.preventDefault();
            scheduleRender();
        };
        viewport.addEventListener("pointerdown", onPointerDown);
        window.addEventListener("pointermove", onPointerMove);
        window.addEventListener("pointerup", onPointerUp);
        viewport.addEventListener("wheel", onWheel, { passive: false });
        window.addEventListener("keydown", onKeyDown);

        // 16:9 取景截图：离屏相机按 16:9 渲染当前视角 → PNG。
        const capture = async () => {
            if (!renderer || !mesh || disposed) return;
            setCapturing(true);
            try {
                const captureWidth = 1920;
                const captureHeight = 1080;
                const captureCamera = camera.clone();
                captureCamera.aspect = captureWidth / captureHeight;
                captureCamera.updateProjectionMatrix();
                const offscreen = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
                offscreen.setSize(captureWidth, captureHeight, false);
                offscreen.outputColorSpace = THREE.SRGBColorSpace;
                offscreen.render(scene, captureCamera);
                const blob = await new Promise<Blob | null>((resolve) => offscreen.domElement.toBlob(resolve, "image/png"));
                offscreen.dispose();
                if (blob && blob.size) propsRef.current.onCapture?.(blob);
                else throw new Error("capture failed");
            } finally {
                setCapturing(false);
            }
        };
        captureRef.current = capture;

        return () => {
            disposed = true;
            invalidateRef.current = null;
            reloadRef.current = null;
            resetRef.current = null;
            captureRef.current = null;
            gridRef.current = null;
            stopObserving();
            viewport.removeEventListener("pointerdown", onPointerDown);
            window.removeEventListener("pointermove", onPointerMove);
            window.removeEventListener("pointerup", onPointerUp);
            viewport.removeEventListener("wheel", onWheel);
            window.removeEventListener("keydown", onKeyDown);
            renderer?.dispose();
            mesh?.geometry.dispose();
            (mesh?.material as THREE.Material | undefined)?.dispose();
            texture?.dispose();
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    useEffect(() => {
        reloadRef.current?.();
    }, [src, mode]);

    return (
        <div className="flex flex-col gap-2">
            <div
                ref={viewportRef}
                className="relative h-[52vh] w-full overflow-hidden rounded-xl border bg-black"
                style={{ touchAction: "none" }}
                role="application"
                aria-label={t("canvas.editors.panoramaViewerAria", { mode: mode === "sphere" ? "720°" : "360°" })}
            >
                <canvas ref={canvasRef} className="block h-full w-full" />
                {showGrid ? (
                    <div
                        className="pointer-events-none absolute inset-0"
                        style={{
                            backgroundImage:
                                "linear-gradient(to right, rgba(255,255,255,0.22) 1px, transparent 1px), linear-gradient(to bottom, rgba(255,255,255,0.22) 1px, transparent 1px)",
                            backgroundSize: `${100 / 3}% ${100 / 3}%`,
                            border: "rgba(255,255,255,0.35) 1px solid",
                        }}
                    />
                ) : null}
                {loading || failed || unavailable ? (
                    <div className="absolute inset-0 grid place-items-center text-sm text-white/80" role="status">
                        {unavailable ? t("canvas.editors.stageUnavailable") : failed ? t("canvas.editors.stageImageFailed") : t("canvas.editors.panoramaLoading")}
                    </div>
                ) : (
                    <span className="pointer-events-none absolute bottom-1.5 left-1/2 -translate-x-1/2 whitespace-nowrap rounded-full bg-black/40 px-2 py-0.5 text-[10px] text-white/80">{t("canvas.editors.panoramaHint")}</span>
                )}
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="opacity-70">{t("canvas.editors.panoramaAngles", { yaw: yawLabel, pitch: pitchLabel })}</span>
                <div className="flex items-center gap-2">
                    <button
                        type="button"
                        className="rounded-md border px-2 py-1 text-[11px]"
                        style={{ borderColor: "rgba(128,128,128,0.35)", background: showGrid ? "rgba(120,119,198,0.85)" : "transparent", color: showGrid ? "#fff" : "inherit" }}
                        aria-pressed={showGrid}
                        onClick={() => {
                            setShowGrid(!showGrid);
                            gridRef.current?.(!showGrid);
                        }}
                    >
                        {t("canvas.editors.panoramaGrid")}
                    </button>
                    <button type="button" className="rounded-md border px-2 py-1 text-[11px]" style={{ borderColor: "rgba(128,128,128,0.35)" }} onClick={() => resetRef.current?.()}>
                        {t("canvas.editors.panoramaReset")}
                    </button>
                    <button
                        type="button"
                        className="rounded-md border border-sky-500 bg-sky-600/90 px-2.5 py-1 text-[11px] font-medium text-white disabled:opacity-50"
                        disabled={!ready || capturing || !onCapture}
                        onClick={() => void captureRef.current?.()}
                    >
                        {capturing ? t("canvas.editors.panoramaCapturing") : t("canvas.editors.panoramaCapture")}
                    </button>
                </div>
            </div>
        </div>
    );
}
