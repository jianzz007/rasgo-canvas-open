import { useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { useTranslation } from "react-i18next";

import { aiOrbitPosition } from "@/lib/canvas/canvas-image-edit-prompts";
import { createRenderScheduler, observeStageSize, useStableRef } from "./stage-common";

/**
 * AI 打光的 3D 灯光台预览（复刻 Toonflow imageLightingStage）：
 * 参考图立在带阴影的图框里，主光/轮廓光是两只真实 SpotLight（1024 阴影贴图），
 * 灯泡手柄可拖拽（横向→方位角 0.8°/px，纵向→仰角 0.6°/px）。
 * 方位为物理约定（+X = 参考图右缘、+Z 指向原相机），与提示词构造器同一坐标系。
 * 背光时对参考图做少量 emissive 透光补偿 —— 参考图是平面，人物轮廓的重打光仍由模型完成。
 * 渲染按需（参数变化/拖动/视角变化才渲染一帧）。
 */
export type LightingStageProps = {
    src: string;
    azimuth: number;
    elevation: number;
    brightness: number;
    lightColor: string;
    rimLight: boolean;
    rimAzimuth: number;
    rimElevation: number;
    rimBrightness: number;
    rimColor: string;
    disabled?: boolean;
    onDragLight: (kind: "key" | "rim", azimuth: number, elevation: number) => void;
};

type HandleState = { kind: "key" | "rim"; label: string; azimuth: number; elevation: number; left: string; top: string; color: string };

const hexColor = (value: string) => (/^#[\da-f]{6}$/i.test(value || "") ? value : "#ffffff");

export function LightingStage(props: LightingStageProps) {
    const { t } = useTranslation();
    const viewportRef = useRef<HTMLDivElement | null>(null);
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const [unavailable, setUnavailable] = useState(false);
    const [imageLoading, setImageLoading] = useState(Boolean(props.src));
    const [imageFailed, setImageFailed] = useState(false);
    const [handles, setHandles] = useState<HandleState[]>([]);

    const propsRef = useStableRef(props);
    const onDragRef = useStableRef(props.onDragLight);
    const invalidateRef = useRef<(() => void) | null>(null);
    const reloadImageRef = useRef<(() => void) | null>(null);

    useEffect(() => {
        const viewport = viewportRef.current;
        const canvas = canvasRef.current;
        if (!viewport || !canvas) return;
        let unavailableLocal = false;

        const scene = new THREE.Scene();
        const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 100);
        camera.position.set(3.6, 2.6, 6.4);
        const imageMaterial = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.85, metalness: 0, side: THREE.DoubleSide, toneMapped: false });
        const imagePlane = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), imageMaterial);
        imagePlane.castShadow = true;
        imagePlane.receiveShadow = true;
        const frame = new THREE.Group();
        const frameMaterial = new THREE.MeshStandardMaterial({ color: 0xb6c2d1, roughness: 0.45, metalness: 0.25 });
        for (let index = 0; index < 4; index += 1) {
            const horizontal = index < 2;
            const edge = new THREE.Mesh(new THREE.BoxGeometry(horizontal ? 1.035 : 0.035, horizontal ? 0.035 : 1, 0.055), frameMaterial);
            edge.position.set(horizontal ? 0 : index === 2 ? -0.5 : 0.5, horizontal ? (index === 0 ? -0.5 : 0.5) : 0, 0);
            edge.castShadow = true;
            edge.receiveShadow = true;
            frame.add(edge);
        }
        const ground = new THREE.Mesh(new THREE.CircleGeometry(2.5, 80), new THREE.MeshStandardMaterial({ color: 0x637184, roughness: 0.95, side: THREE.DoubleSide, transparent: true, opacity: 0.7 }));
        ground.rotation.x = -Math.PI / 2;
        ground.position.y = -1.9;
        ground.receiveShadow = true;
        scene.add(imagePlane, frame, ground, new THREE.AmbientLight(0xffffff, 0.55));

        const RADIUS = 3.2;
        const lightSources = (["key", "rim"] as const).map((kind) => {
            const bulb = new THREE.Mesh(new THREE.SphereGeometry(0.09, 20, 12), new THREE.MeshBasicMaterial({ toneMapped: false, depthTest: false }));
            const glow = new THREE.Sprite(new THREE.SpriteMaterial({ transparent: true, depthWrite: false, depthTest: false, toneMapped: false }));
            glow.scale.setScalar(0.65);
            bulb.add(glow);
            bulb.renderOrder = 2;
            const lamp = new THREE.SpotLight(0xffffff, 0, 0, 1.05, 0.65, 0);
            lamp.target = imagePlane;
            lamp.castShadow = true;
            lamp.shadow.mapSize.set(1024, 1024);
            lamp.shadow.camera.near = 0.1;
            lamp.shadow.camera.far = 10;
            lamp.shadow.bias = -0.0002;
            lamp.shadow.normalBias = 0.015;
            const line = new THREE.Line(
                new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3()]),
                new THREE.LineBasicMaterial({ transparent: true, opacity: 0.3 }),
            );
            scene.add(bulb, lamp, line);
            return { kind, bulb, glow, lamp, line };
        });

        let renderer: THREE.WebGLRenderer | undefined;
        let controls: OrbitControls | undefined;
        let texture: THREE.Texture | undefined;
        let glowTexture: THREE.CanvasTexture | undefined;
        let imageVersion = 0;
        let disposed = false;

        const project = (position: THREE.Vector3) => {
            const point = position.clone().project(camera);
            return { left: `${(point.x + 1) * 50}%`, top: `${(1 - point.y) * 50}%` };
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
            if (size.x !== width || size.y !== height) {
                renderer.setSize(width, height, false);
                camera.aspect = width / height;
                camera.updateProjectionMatrix();
            }
            camera.updateMatrixWorld();
            imageMaterial.emissive.set(0xffffff);
            imageMaterial.emissiveIntensity = 0.12;
            frameMaterial.emissive.set(0x000000);
            const nextHandles: HandleState[] = [];
            for (const source of lightSources) {
                const isRim = source.kind === "rim";
                const enabled = !isRim || currentProps.rimLight;
                source.bulb.visible = source.lamp.visible = source.line.visible = enabled;
                if (!enabled) continue;
                const azimuth = isRim ? currentProps.rimAzimuth : currentProps.azimuth;
                const elevation = isRim ? currentProps.rimElevation : currentProps.elevation;
                const brightness = isRim ? currentProps.rimBrightness : currentProps.brightness;
                const color = hexColor(isRim ? currentProps.rimColor : currentProps.lightColor);
                const strength = THREE.MathUtils.clamp(Number.isFinite(brightness) ? brightness : 50, 0, 100) / 100;
                source.bulb.position.copy(aiOrbitPosition(azimuth, elevation, 1)).multiplyScalar(RADIUS);
                (source.bulb.material as THREE.MeshBasicMaterial).color.set(color);
                source.glow.material.color.set(color);
                source.glow.material.opacity = 0.15 + strength * 0.65;
                source.lamp.position.copy(source.bulb.position);
                source.lamp.color.set(color);
                source.lamp.intensity = strength * 4.5;
                source.line.material.color.set(color);
                source.line.material.opacity = 0.3;
                const positions = source.line.geometry.getAttribute("position");
                positions.setXYZ(1, source.bulb.position.x, source.bulb.position.y, source.bulb.position.z);
                positions.needsUpdate = true;
                source.line.geometry.computeBoundingSphere();
                if (isRim) {
                    // 背光仅作少量透光与图框补偿：参考图是平面，人物轮廓的重打光由生成模型完成。
                    const transmission = Math.max(0, -source.bulb.position.z / RADIUS) * strength;
                    imageMaterial.emissive.lerp(source.lamp.color, transmission * 0.5);
                    imageMaterial.emissiveIntensity += transmission * 0.14;
                    frameMaterial.emissive.copy(source.lamp.color).multiplyScalar(transmission * 0.3);
                }
                const projected = project(source.bulb.position);
                nextHandles.push({ kind: source.kind, label: isRim ? t("canvas.editors.lightingRimBulb") : t("canvas.editors.lightingKeyBulb"), azimuth: Math.round(azimuth), elevation: Math.round(elevation), left: projected.left, top: projected.top, color });
            }
            setHandles(nextHandles);
            renderer.render(scene, camera);
        };
        const scheduleRender = createRenderScheduler(render);
        invalidateRef.current = scheduleRender;

        const makeGlowTexture = () => {
            const size = 128;
            const glowCanvas = document.createElement("canvas");
            glowCanvas.width = glowCanvas.height = size;
            const context = glowCanvas.getContext("2d");
            if (!context) return undefined;
            const gradient = context.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
            gradient.addColorStop(0, "rgba(255,255,255,0.9)");
            gradient.addColorStop(1, "rgba(255,255,255,0)");
            context.fillStyle = gradient;
            context.fillRect(0, 0, size, size);
            return new THREE.CanvasTexture(glowCanvas);
        };

        const loadImage = () => {
            const version = ++imageVersion;
            texture?.dispose();
            texture = undefined;
            imageMaterial.map = null;
            imageMaterial.color.set(0xffffff);
            imageMaterial.needsUpdate = true;
            imagePlane.scale.set(2.2, 1.6, 1);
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
                    imagePlane.scale.set(ratio >= 1 ? 2.2 : 2.2 * ratio, ratio >= 1 ? 2.2 / ratio : 2.2, 1);
                    frame.scale.copy(imagePlane.scale);
                    imageMaterial.map = loaded;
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
            renderer.shadowMap.enabled = true;
            renderer.shadowMap.type = THREE.PCFSoftShadowMap;
            glowTexture = makeGlowTexture();
            for (const source of lightSources) {
                source.glow.material.map = glowTexture ?? null;
                source.glow.material.needsUpdate = true;
            }
            controls = new OrbitControls(camera, canvas);
            controls.enablePan = false;
            controls.enableDamping = false;
            controls.minDistance = 3;
            controls.maxDistance = 16;
            controls.minPolarAngle = 0.2;
            controls.maxPolarAngle = Math.PI - 0.2;
            controls.target.set(0, 0, 0);
            controls.enabled = !propsRef.current.disabled;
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
            stopObserving();
            controls?.dispose();
            renderer?.dispose();
            texture?.dispose();
            glowTexture?.dispose();
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    useEffect(() => {
        invalidateRef.current?.();
    }, [props.azimuth, props.elevation, props.brightness, props.lightColor, props.rimLight, props.rimAzimuth, props.rimElevation, props.rimBrightness, props.rimColor]);
    useEffect(() => {
        reloadImageRef.current?.();
    }, [props.src]);

    const startDrag = (kind: "key" | "rim") => (event: React.PointerEvent) => {
        if (props.disabled || event.button !== 0) return;
        event.preventDefault();
        event.stopPropagation();
        const element = event.currentTarget as Element;
        element.setPointerCapture(event.pointerId);
        const drag = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, azimuth: kind === "rim" ? props.rimAzimuth : props.azimuth, elevation: kind === "rim" ? props.rimElevation : props.elevation };
        const move = (moveEvent: PointerEvent) => {
            if (moveEvent.pointerId !== drag.pointerId) return;
            moveEvent.preventDefault();
            onDragRef.current(kind, Math.round((((drag.azimuth + (moveEvent.clientX - drag.x) * 0.8 + 180) % 360) + 360) % 360 - 180), Math.round(THREE.MathUtils.clamp(drag.elevation - (moveEvent.clientY - drag.y) * 0.6, -90, 90)));
        };
        const finish = () => {
            window.removeEventListener("pointermove", move);
            window.removeEventListener("pointerup", finish);
            window.removeEventListener("pointercancel", finish);
        };
        window.addEventListener("pointermove", move);
        window.addEventListener("pointerup", finish);
        window.addEventListener("pointercancel", finish);
    };

    return (
        <div ref={viewportRef} className="relative h-full min-h-[300px] w-full overflow-hidden rounded-[12px] bg-[#0e0e11]" style={{ touchAction: "none" }}>
            <canvas ref={canvasRef} className="block h-full w-full" />
            {handles.map((handle) => (
                <button
                    key={handle.kind}
                    type="button"
                    className="absolute z-10 flex h-7 w-7 -translate-x-1/2 -translate-y-1/2 cursor-grab items-center justify-center rounded-full border text-[10px] font-semibold shadow-lg active:cursor-grabbing"
                    style={{ left: handle.left, top: handle.top, background: handle.kind === "key" ? handle.color : "rgba(15,15,15,0.55)", borderColor: handle.color, color: handle.kind === "key" ? pickTextColor(handle.color) : handle.color }}
                    disabled={props.disabled}
                    aria-label={t("canvas.editors.lightingBulbAria", { label: handle.label, azimuth: handle.azimuth, elevation: handle.elevation })}
                    title={t("canvas.editors.lightingStageDragHint")}
                    onPointerDown={startDrag(handle.kind)}
                >
                    {handle.kind === "key" ? t("canvas.editors.lightingKeyBulb").slice(0, 1) : t("canvas.editors.lightingRimBulb").slice(0, 1)}
                </button>
            ))}
            {imageLoading || imageFailed ? (
                <span className="absolute left-1/2 top-2 -translate-x-1/2 rounded-full bg-black/50 px-2 py-0.5 text-[11px] text-white" role="status">
                    {imageLoading ? t("canvas.editors.stageLoadingImage") : t("canvas.editors.stageImageFailed")}
                </span>
            ) : null}
            <span className="pointer-events-none absolute bottom-3 right-3 whitespace-nowrap rounded-full bg-black/45 px-2.5 py-0.5 text-[10px] text-white/70">{t("canvas.editors.lightingStageHint")}</span>
            {unavailable ? <div className="absolute inset-0 grid place-items-center text-sm text-white/80">{t("canvas.editors.stageUnavailable")}</div> : null}
        </div>
    );
}

function pickTextColor(hex: string) {
    const match = /^#([\da-f]{6})$/i.exec(hex || "");
    if (!match) return "#111";
    const value = parseInt(match[1], 16);
    const luma = 0.299 * ((value >> 16) & 255) + 0.587 * ((value >> 8) & 255) + 0.114 * (value & 255);
    return luma > 150 ? "#171717" : "#ffffff";
}
