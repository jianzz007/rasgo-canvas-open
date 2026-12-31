import { useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { useTranslation } from "react-i18next";

import { aiOrbitPosition } from "@/lib/canvas/canvas-image-edit-prompts";
import { createRenderScheduler, observeStageSize, useStableRef } from "./stage-common";

/**
 * AI 转面的 3D 转台预览（复刻 Toonflow imageMultiAngleStage）：
 * 参考图作为空间中的平面，相机手柄绕它转。方位角为物理约定（+X = 参考图右缘、
 * +Z 指向原相机、原相机在 (0,0,4.8)）——画布 UI 的「向右旋转」在 dialog 层换算，这里不重复。
 * 两种视图：orbit = 总览（网格/轨道环/相机模型/视锥 + 可旋转视角）；camera = 目标相机构图（所见即所得）。
 * 渲染全部按需（参数变化/拖动/视角变化才渲染一帧），没有常驻循环。
 */
export type AngleStageProps = {
    src: string;
    /** 物理方位角（度，-180~180）。 */
    azimuth: number;
    elevation: number;
    distance: number;
    lens: "standard" | "wide";
    viewMode: "orbit" | "camera";
    disabled?: boolean;
    onChangeAzimuth: (value: number) => void;
    onChangeElevation: (value: number) => void;
    onChangeDistance: (value: number) => void;
    onAspectRatio: (ratio: number) => void;
};

type HandleStyle = { left: string; top: string; visibility: "visible" | "hidden" };
type DirectionLabel = { text: string; left: string; top: string };

export function AngleStage(props: AngleStageProps) {
    const { t } = useTranslation();
    const viewportRef = useRef<HTMLDivElement | null>(null);
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const [unavailable, setUnavailable] = useState(false);
    const [imageLoading, setImageLoading] = useState(Boolean(props.src));
    const [imageFailed, setImageFailed] = useState(false);
    const [handleStyle, setHandleStyle] = useState<HandleStyle>({ left: "50%", top: "50%", visibility: "visible" });
    const [labels, setLabels] = useState<DirectionLabel[]>([]);

    const propsRef = useStableRef(props);
    const callbacksRef = useStableRef({
        onChangeAzimuth: props.onChangeAzimuth,
        onChangeElevation: props.onChangeElevation,
        onChangeDistance: props.onChangeDistance,
        onAspectRatio: props.onAspectRatio,
    });
    const invalidateRef = useRef<(() => void) | null>(null);
    const reloadImageRef = useRef<(() => void) | null>(null);
    const setControlsEnabledRef = useRef<((enabled: boolean) => void) | null>(null);

    useEffect(() => {
        const viewport = viewportRef.current;
        const canvas = canvasRef.current;
        if (!viewport || !canvas) return;
        let unavailableLocal = false;

        const scene = new THREE.Scene();
        const overviewCamera = new THREE.PerspectiveCamera(42, 1, 0.1, 100);
        const targetCamera = new THREE.PerspectiveCamera(40, 1, 0.05, 100);
        const frustumCamera = new THREE.PerspectiveCamera(40, 1, 0.18, 4.8);
        const imageMaterial = new THREE.MeshBasicMaterial({ color: 0xcbd5e1, side: THREE.FrontSide, toneMapped: false });
        const imagePlane = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), imageMaterial);
        const imageBack = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ color: 0x64748b, side: THREE.BackSide, toneMapped: false }));
        imagePlane.add(imageBack);
        const frame = new THREE.LineLoop(
            new THREE.BufferGeometry().setFromPoints([
                new THREE.Vector3(-0.505, -0.505, 0),
                new THREE.Vector3(0.505, -0.505, 0),
                new THREE.Vector3(0.505, 0.505, 0),
                new THREE.Vector3(-0.505, 0.505, 0),
            ]),
            new THREE.LineBasicMaterial({ color: 0x64748b }),
        );
        scene.add(imagePlane, frame);

        const guides = new THREE.Group();
        const grid = new THREE.GridHelper(2, 16, 0x94a3b8, 0x94a3b8);
        const gridMaterial = grid.material as THREE.Material;
        gridMaterial.transparent = true;
        gridMaterial.opacity = 0.15;
        grid.position.y = -1.6;
        const orbitRing = new THREE.Mesh(new THREE.TorusGeometry(1, 0.003, 6, 100), new THREE.MeshBasicMaterial({ color: 0x94a3b8, transparent: true, opacity: 0.55 }));
        orbitRing.rotation.x = Math.PI / 2;
        const verticalRing = new THREE.Mesh(new THREE.TorusGeometry(1, 0.002, 6, 100), new THREE.MeshBasicMaterial({ color: 0x94a3b8, transparent: true, opacity: 0.2 }));
        guides.add(grid, orbitRing, verticalRing);
        scene.add(guides);

        const cameraModel = new THREE.Group();
        const cameraBody = new THREE.Mesh(new THREE.BoxGeometry(0.48, 0.34, 0.28), new THREE.MeshBasicMaterial({ color: 0x0284c7 }));
        const cameraLens = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.16, 0.24, 20), new THREE.MeshBasicMaterial({ color: 0x38bdf8 }));
        cameraLens.rotation.x = Math.PI / 2;
        cameraLens.position.z = -0.23;
        const viewfinder = new THREE.Mesh(new THREE.BoxGeometry(0.18, 0.09, 0.16), new THREE.MeshBasicMaterial({ color: 0x0369a1 }));
        viewfinder.position.set(-0.06, 0.21, 0);
        cameraModel.add(cameraBody, cameraLens, viewfinder);
        cameraModel.scale.setScalar(1.4);
        const cameraFrustum = new THREE.CameraHelper(frustumCamera);
        const frustumColor = new THREE.Color(0x38bdf8);
        cameraFrustum.setColors(frustumColor, frustumColor, frustumColor, frustumColor, frustumColor);
        const frustumMaterials = Array.isArray(cameraFrustum.material) ? cameraFrustum.material : [cameraFrustum.material];
        for (const material of frustumMaterials) {
            material.transparent = true;
            material.opacity = 0.28;
        }
        scene.add(cameraModel, cameraFrustum);

        let renderer: THREE.WebGLRenderer | undefined;
        let controls: OrbitControls | undefined;
        let texture: THREE.Texture | undefined;
        let imageVersion = 0;
        let disposed = false;

        const project = (position: THREE.Vector3) => {
            const point = position.clone().project(overviewCamera);
            return { left: `${(point.x + 1) * 50}%`, top: `${(1 - point.y) * 50}%`, visibility: point.z > 1 || point.z < -1 ? ("hidden" as const) : ("visible" as const) };
        };

        const render = () => {
            if (!renderer || unavailableLocal || disposed) return;
            const width = viewport.clientWidth;
            const height = viewport.clientHeight;
            if (!width || !height) return;
            const currentProps = propsRef.current;
            const pixelRatio = Math.min(window.devicePixelRatio || 1, 2);
            if (renderer.getPixelRatio() !== pixelRatio) renderer.setPixelRatio(pixelRatio);
            const size = renderer.getSize(new THREE.Vector2());
            if (size.x !== width || size.y !== height) renderer.setSize(width, height, false);
            const distance = THREE.MathUtils.clamp(Number.isFinite(currentProps.distance) ? currentProps.distance : 4.8, 2, 10);
            targetCamera.position.copy(aiOrbitPosition(currentProps.azimuth, currentProps.elevation, distance));
            targetCamera.lookAt(0, 0, 0);
            targetCamera.aspect = overviewCamera.aspect = frustumCamera.aspect = width / height;
            targetCamera.setFocalLength(currentProps.lens === "wide" ? 24 : 50);
            targetCamera.updateMatrixWorld();
            overviewCamera.updateProjectionMatrix();
            overviewCamera.updateMatrixWorld();
            frustumCamera.position.copy(targetCamera.position);
            frustumCamera.quaternion.copy(targetCamera.quaternion);
            frustumCamera.fov = targetCamera.fov;
            frustumCamera.far = distance;
            frustumCamera.updateProjectionMatrix();
            frustumCamera.updateMatrixWorld();
            cameraFrustum.update();
            cameraModel.position.copy(targetCamera.position);
            cameraModel.quaternion.copy(targetCamera.quaternion);
            const overview = currentProps.viewMode === "orbit";
            guides.visible = cameraModel.visible = cameraFrustum.visible = overview;
            orbitRing.scale.setScalar(distance);
            verticalRing.scale.setScalar(distance);
            grid.scale.set(distance + 0.6, 1, distance + 0.6);
            if (overview) {
                setHandleStyle(project(targetCamera.position));
                setLabels([
                    { text: t("canvas.editors.stageLabelOriginal"), ...project(new THREE.Vector3(0, -0.3, 4.8)) },
                    { text: t("canvas.editors.stageLabelBehind"), ...project(new THREE.Vector3(0, -0.3, -distance - 0.25)) },
                    { text: t("canvas.editors.stageLabelLeft"), ...project(new THREE.Vector3(-distance - 0.25, -0.3, 0)) },
                    { text: t("canvas.editors.stageLabelRight"), ...project(new THREE.Vector3(distance + 0.25, -0.3, 0)) },
                ]);
            }
            // 单张图片只表示参考平面，背面用纯色避免镜像误导；主体的新视角由生成模型补全。
            renderer.render(scene, overview ? overviewCamera : targetCamera);
        };
        const scheduleRender = createRenderScheduler(render);
        invalidateRef.current = scheduleRender;
        setControlsEnabledRef.current = (enabled) => {
            if (controls) controls.enabled = enabled;
        };

        const loadImage = () => {
            const version = ++imageVersion;
            texture?.dispose();
            texture = undefined;
            imageMaterial.map = null;
            imageMaterial.color.set(0xcbd5e1);
            imageMaterial.needsUpdate = true;
            imagePlane.scale.set(2.7, 1.8, 1);
            frame.scale.copy(imagePlane.scale);
            setImageFailed(false);
            setImageLoading(Boolean(propsRef.current.src));
            scheduleRender();
            const src = propsRef.current.src;
            if (!src) return;
            new THREE.TextureLoader().load(
                src,
                (loaded) => {
                    if (disposed || version !== imageVersion) {
                        loaded.dispose();
                        return;
                    }
                    texture = loaded;
                    loaded.colorSpace = THREE.SRGBColorSpace;
                    const image = loaded.image as HTMLImageElement;
                    const ratio = image.naturalWidth / image.naturalHeight;
                    callbacksRef.current.onAspectRatio(ratio);
                    imagePlane.scale.set(ratio >= 1 ? 2.7 : 2.7 * ratio, ratio >= 1 ? 2.7 / ratio : 2.7, 1);
                    frame.scale.copy(imagePlane.scale);
                    imageMaterial.map = loaded;
                    imageMaterial.color.set(0xffffff);
                    imageMaterial.needsUpdate = true;
                    setImageLoading(false);
                    scheduleRender();
                },
                undefined,
                () => {
                    if (disposed || version !== imageVersion) return;
                    setImageLoading(false);
                    setImageFailed(true);
                },
            );
        };
        reloadImageRef.current = loadImage;

        try {
            renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true });
            renderer.outputColorSpace = THREE.SRGBColorSpace;
            const initialDistance = THREE.MathUtils.clamp(Number.isFinite(propsRef.current.distance) ? propsRef.current.distance : 4.8, 4.8, 10);
            overviewCamera.position.set(7.4, 5.4, 10.2).multiplyScalar(initialDistance / 4.8);
            controls = new OrbitControls(overviewCamera, canvas);
            controls.enablePan = false;
            controls.enableDamping = false;
            controls.minDistance = 5;
            controls.maxDistance = 40;
            controls.minPolarAngle = 0.15;
            controls.maxPolarAngle = Math.PI - 0.15;
            controls.enabled = !propsRef.current.disabled && propsRef.current.viewMode === "orbit";
            controls.update();
            controls.addEventListener("change", scheduleRender);
        } catch {
            unavailableLocal = true;
            setUnavailable(true);
        }

        const stopObserving = observeStageSize(viewport, scheduleRender);
        loadImage();

        return () => {
            disposed = true;
            invalidateRef.current = null;
            reloadImageRef.current = null;
            setControlsEnabledRef.current = null;
            stopObserving();
            controls?.dispose();
            renderer?.dispose();
            texture?.dispose();
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // 参数变化 → 渲染一帧；src 变化 → 重载纹理；视图模式 → 更新 OrbitControls 可用性。
    useEffect(() => {
        invalidateRef.current?.();
    }, [props.azimuth, props.elevation, props.distance, props.lens, props.viewMode]);
    useEffect(() => {
        reloadImageRef.current?.();
    }, [props.src]);
    useEffect(() => {
        setControlsEnabledRef.current?.(!props.disabled && props.viewMode === "orbit");
    }, [props.disabled, props.viewMode]);

    return (
        <div ref={viewportRef} className="relative h-full min-h-[300px] w-full overflow-hidden rounded-[12px] bg-[#0e0e11]" style={{ touchAction: "none" }}>
            <canvas ref={canvasRef} className="block h-full w-full" />
            {props.viewMode === "orbit"
                ? labels.map((label) => (
                      <span key={label.text} className="pointer-events-none absolute whitespace-nowrap text-[10px] opacity-70" style={{ left: label.left, top: label.top, transform: "translate(-50%, -50%)" }}>
                          {label.text}
                      </span>
                  ))
                : null}
            {props.viewMode === "orbit" ? <AngleCameraHandle style={handleStyle} azimuth={props.azimuth} elevation={props.elevation} distance={props.distance} disabled={props.disabled} onChange={callbacksRef.current} /> : null}
            {imageLoading || imageFailed ? (
                <span className="absolute left-1/2 top-2 -translate-x-1/2 rounded-full bg-black/50 px-2 py-0.5 text-[11px] text-white" role="status">
                    {imageLoading ? t("canvas.editors.stageLoadingImage") : t("canvas.editors.stageImageFailed")}
                </span>
            ) : null}
            <span className="pointer-events-none absolute bottom-3 right-3 whitespace-nowrap rounded-full bg-black/45 px-2.5 py-0.5 text-[10px] text-white/70">
                {props.viewMode === "orbit" ? t("canvas.editors.stageHintOrbit") : t("canvas.editors.stageHintCamera")}
            </span>
            {unavailable ? <div className="absolute inset-0 grid place-items-center text-sm text-white/80">{t("canvas.editors.stageUnavailable")}</div> : null}
        </div>
    );
}

function AngleCameraHandle({
    style,
    azimuth,
    elevation,
    distance,
    disabled,
    onChange,
}: {
    style: HandleStyle;
    azimuth: number;
    elevation: number;
    distance: number;
    disabled?: boolean;
    onChange: { onChangeAzimuth: (value: number) => void; onChangeElevation: (value: number) => void; onChangeDistance: (value: number) => void };
}) {
    const { t } = useTranslation();
    const dragRef = useRef<{ pointerId: number; x: number; y: number; azimuth: number; elevation: number } | null>(null);

    const setDirection = (nextAzimuth: number, nextElevation: number) => {
        onChange.onChangeAzimuth(Math.round((((nextAzimuth + 180) % 360) + 360) % 360 - 180));
        onChange.onChangeElevation(Math.round(THREE.MathUtils.clamp(nextElevation, -80, 80)));
    };

    return (
        <button
            type="button"
            className="absolute z-10 flex -translate-x-1/2 -translate-y-1/2 cursor-grab items-center gap-1 rounded-full border border-sky-400 bg-sky-600/90 px-2 py-0.5 text-[10px] font-medium text-white shadow-lg active:cursor-grabbing"
            style={{ left: style.left, top: style.top, visibility: style.visibility }}
            disabled={disabled}
            aria-label={t("canvas.editors.stageCameraAria", { azimuth: Math.round(azimuth), elevation: Math.round(elevation), distance: distance.toFixed(1) })}
            title={t("canvas.editors.stageCameraTitle")}
            onPointerDown={(event) => {
                if (disabled || event.button !== 0) return;
                event.preventDefault();
                event.stopPropagation();
                event.currentTarget.setPointerCapture(event.pointerId);
                dragRef.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, azimuth, elevation };
            }}
            onPointerMove={(event) => {
                const drag = dragRef.current;
                if (!drag || drag.pointerId !== event.pointerId) return;
                event.preventDefault();
                event.stopPropagation();
                setDirection(drag.azimuth + (event.clientX - drag.x) * 0.8, drag.elevation - (event.clientY - drag.y) * 0.6);
            }}
            onPointerUp={(event) => {
                if (dragRef.current?.pointerId !== event.pointerId) return;
                dragRef.current = null;
            }}
            onPointerCancel={() => {
                dragRef.current = null;
            }}
            onKeyDown={(event) => {
                if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "+", "=", "-", "PageUp", "PageDown"].includes(event.key)) return;
                event.preventDefault();
                event.stopPropagation();
                if (["+", "=", "-", "PageUp", "PageDown"].includes(event.key)) {
                    const direction = ["+", "=", "PageUp"].includes(event.key) ? -1 : 1;
                    onChange.onChangeDistance(Math.round(THREE.MathUtils.clamp(distance + direction * (event.shiftKey ? 0.1 : 0.5), 2, 10) * 10) / 10);
                    return;
                }
                const step = event.shiftKey ? 1 : 5;
                setDirection(azimuth + (event.key === "ArrowRight" ? step : event.key === "ArrowLeft" ? -step : 0), elevation + (event.key === "ArrowUp" ? step : event.key === "ArrowDown" ? -step : 0));
            }}
        >
            {t("canvas.editors.stageCameraLabel")}
        </button>
    );
}
