import { useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";

import {
    materialPresets,
    type AiMaterialBackground,
    type AiMaterialDepth,
    type AiMaterialPattern,
    type AiMaterialRefMode,
    type MaterialPbrSpec,
} from "@/lib/canvas/canvas-image-edit-prompts";
import { createRenderScheduler, observeStageSize, useStableRef } from "./stage-common";

export type MaterialPreviewShape = "letter" | "orb";

export type MaterialStageProps = {
    /** 当前选中的材质预设 id（空串表示纯参考图或自定义） */
    presetId: string;
    /** 预览几何形态：letter=立体字母 A / orb=材质球 */
    shape: MaterialPreviewShape;
    /** 立体形态（实时影响字母 A 的挤出厚度与圆润膨胀程度） */
    depth: AiMaterialDepth;
    /** 表面光泽度 0~100（undefined 跟随预设默认） */
    gloss?: number;
    /** 金属质感 0~100（undefined 跟随预设默认） */
    metalness?: number;
    /** 自定义染色（#rrggbb 或空串） */
    tint?: string;
    /** 叠加表面工艺特效 id 列表 */
    effects?: string[];
    /** 输出背景模式（联动 3D 影棚明暗与真实折射背墙） */
    background?: AiMaterialBackground;
    /** 参考图地址（material 模式实时贴表面纹理；kv 模式实时做 3D 环境反射贴图） */
    referenceUrl?: string;
    refMode: AiMaterialRefMode;
    /** 紧凑浮窗模式 */
    compact?: boolean;
};

type GlassUniforms = {
    uCenterAlpha: { value: number };
    uEdgeAlpha: { value: number };
    uRimTint: { value: THREE.Color };
    uIsLight: { value: number };
    uBackWallMode: { value: number };
};

const FALLBACK_PBR: MaterialPbrSpec = {
    color: "#e6edf6",
    metalness: 0.72,
    roughness: 0.16,
    clearcoat: 0.55,
    pattern: "none",
    defaultGloss: 82,
};

/**
 * 真光学物理级 WebGL PBR 3D 材质实时预览舞台：
 * - 非透光材质（金属/器物/柔塑/全息/霓虹）：商业高调影棚 HDRI + 物理 PBR 着色；
 * - 透光玻璃系（晶透玻璃/磨砂亚克力/冰雕寒霜/水波琥珀/温润翡翠）：采用专业双面物理菲涅尔（Fresnel）
 *   光学渲染管线（BackSide 厚壁内折光 → 内部悬浮气泡 → FrontSide 中心高透 + 边缘亮折射壁 → 透明高光水珠），
 *   彻底解决 Three.js transmission 在纯色改色时变成不透明塑料的缺陷，改色、看穿背景与内部气泡全真可见！
 */
export function MaterialStage(props: MaterialStageProps) {
    const viewportRef = useRef<HTMLDivElement | null>(null);
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const [unavailable, setUnavailable] = useState(false);

    const propsRef = useStableRef(props);
    const syncRef = useRef<(() => void) | null>(null);
    const syncRefTextureRef = useRef<(() => void) | null>(null);

    useEffect(() => {
        const viewport = viewportRef.current;
        const canvas = canvasRef.current;
        if (!viewport || !canvas) return;

        let disposed = false;
        let renderer: THREE.WebGLRenderer | undefined;
        let controls: OrbitControls | undefined;
        let pmrem: THREE.PMREMGenerator | undefined;
        let studioLightEnvRT: THREE.WebGLRenderTarget | undefined;
        let studioDarkEnvRT: THREE.WebGLRenderTarget | undefined;
        let holoEnvRT: THREE.WebGLRenderTarget | undefined;
        let glassEnvRT: THREE.WebGLRenderTarget | undefined;
        let kvEnvRT: THREE.WebGLRenderTarget | undefined;
        let refColorTex: THREE.Texture | undefined;
        let refBumpTex: THREE.CanvasTexture | undefined;
        const patternCache = new Map<
            string,
            { bump?: THREE.CanvasTexture; color?: THREE.CanvasTexture; emissive?: THREE.CanvasTexture }
        >();

        const scene = new THREE.Scene();
        const camera = new THREE.PerspectiveCamera(34, 1, 0.1, 40);
        camera.position.set(0.38, 0.28, 4.18);

        const keyLight = new THREE.DirectionalLight(0xffffff, 2.4);
        keyLight.position.set(2.8, 3.8, 4.4);
        const fillLight = new THREE.DirectionalLight(0xe0eeff, 1.35);
        fillLight.position.set(-3.4, 1.6, 3.2);
        const rimLight = new THREE.DirectionalLight(0xffffff, 2.2);
        rimLight.position.set(-1.6, 2.8, -3.4);
        const bounceLight = new THREE.HemisphereLight(0xf6f9ff, 0x9aa3b2, 0.78);
        scene.add(keyLight, fillLight, rimLight, bounceLight);

        // 场景内真实影棚背墙（让透明玻璃中心清晰看穿背后的暗调棋盘格 / 柔光棚拍斜纹！）
        const darkBackdropTex = createStudioWallTexture("dark");
        const lightBackdropTex = createStudioWallTexture("light");
        const checkerBackdropTex = createStudioWallTexture("checker");
        const backdropWallMat = new THREE.MeshBasicMaterial({
            map: darkBackdropTex,
            side: THREE.FrontSide,
            depthWrite: true,
        });
        const backdropWall = new THREE.Mesh(new THREE.PlaneGeometry(14, 14), backdropWallMat);
        backdropWall.position.set(0, 0, -3.2);
        backdropWall.renderOrder = 0;
        scene.add(backdropWall);

        // 底座柔光投影（透光玻璃时带一丝冰蓝/染色折射焦散光斑！）
        const shadowDiscTex = createSoftShadowTexture();
        const shadowDiscMat = new THREE.MeshBasicMaterial({
            map: shadowDiscTex,
            color: new THREE.Color("#000000"),
            transparent: true,
            opacity: 0.34,
            depthWrite: false,
        });
        const shadowDisc = new THREE.Mesh(new THREE.PlaneGeometry(2.6, 2.6), shadowDiscMat);
        shadowDisc.rotation.x = -Math.PI / 2;
        shadowDisc.position.y = -0.96;
        shadowDisc.renderOrder = 0;
        scene.add(shadowDisc);

        const subjectGroup = new THREE.Group();
        subjectGroup.rotation.set(0.14, -0.34, 0);
        scene.add(subjectGroup);

        // 1. 不透明 PBR 材质（金属 / 器物 / 柔塑 / 全息 / 霓虹 / 参考图）
        const opaqueMaterial = new THREE.MeshPhysicalMaterial({
            color: new THREE.Color("#f0f4fa"),
            metalness: 1,
            roughness: 0.06,
            clearcoat: 0.75,
            clearcoatRoughness: 0.06,
            envMapIntensity: 1.65,
        });

        // 2. 真·双面物理菲涅尔光学玻璃材质（正面中心高透看穿背后，倒角/侧壁强菲涅尔高亮厚玻璃折射！）
        const glassFrontUniforms: GlassUniforms = {
            uCenterAlpha: { value: 0.14 },
            uEdgeAlpha: { value: 0.92 },
            uRimTint: { value: new THREE.Color("#38bdf8") },
            uIsLight: { value: 0 },
            uBackWallMode: { value: 0 },
        };
        const glassFrontMat = createFresnelGlassMaterial(glassFrontUniforms, THREE.FrontSide);

        const glassBackUniforms: GlassUniforms = {
            uCenterAlpha: { value: 0.1 },
            uEdgeAlpha: { value: 0.56 },
            uRimTint: { value: new THREE.Color("#38bdf8") },
            uIsLight: { value: 0 },
            uBackWallMode: { value: 1 },
        };
        const glassBackMat = createFresnelGlassMaterial(glassBackUniforms, THREE.BackSide);

        // 3. 24K 金边倒角轮廓壳（用于勾选「金边倒角」时的实体高亮金边，无虚线 z-fighting）
        const goldRimMat = new THREE.MeshPhysicalMaterial({
            color: new THREE.Color("#f6c85f"),
            emissive: new THREE.Color("#9a6714"),
            emissiveIntensity: 0.25,
            metalness: 0.98,
            roughness: 0.14,
            clearcoat: 0.8,
            side: THREE.BackSide,
        });

        // 4. 玻璃内棱折光微线（强化倒角光学折线层次，polygonOffset 杜绝闪烁断线）
        const glassEdgeMat = new THREE.LineBasicMaterial({
            color: new THREE.Color("#bfefff"),
            transparent: true,
            opacity: 0.52,
            depthWrite: false,
        });

        let currentGeometryKey = "";
        let lastAspectFit = 1;
        const initGeom = createGeometryFor("letter", "extrude");

        // 渲染层次严格排序：1=玻璃背壁 → 2=内部微气泡 → 3=玻璃/主体外壁 → 4=玻璃棱线 → 5=表面透明高光水珠
        const glassBackMesh = new THREE.Mesh(initGeom, glassBackMat);
        glassBackMesh.visible = false;
        glassBackMesh.renderOrder = 1;

        const mesh = new THREE.Mesh(initGeom, opaqueMaterial);
        mesh.renderOrder = 3;

        const goldRimMesh = new THREE.Mesh(initGeom, goldRimMat);
        goldRimMesh.visible = false;
        goldRimMesh.scale.set(1.032, 1.028, 1.035);
        goldRimMesh.renderOrder = 1;

        const edgeLines = new THREE.LineSegments(new THREE.EdgesGeometry(initGeom, 28), glassEdgeMat);
        edgeLines.visible = false;
        edgeLines.scale.setScalar(1.003);
        edgeLines.renderOrder = 4;

        // 5. 晶莹透明 3D 凝露水珠（菲涅尔透明水滴：中心看穿底层玻璃、边缘折射暗环 + 顶部纯白镜面高光点！）
        const dropletGeom = new THREE.SphereGeometry(0.032, 16, 12);
        const dropletUniforms: GlassUniforms = {
            uCenterAlpha: { value: 0.12 },
            uEdgeAlpha: { value: 0.88 },
            uRimTint: { value: new THREE.Color("#ffffff") },
            uIsLight: { value: 0 },
            uBackWallMode: { value: 0 },
        };
        const dropletMat = createFresnelGlassMaterial(dropletUniforms, THREE.FrontSide);
        dropletMat.roughness = 0.02;
        dropletMat.clearcoat = 1.0;
        dropletMat.clearcoatRoughness = 0.01;
        const dropletGroup = new THREE.Group();
        dropletGroup.visible = false;
        dropletGroup.renderOrder = 5;

        // 6. 体内悬浮微气泡（renderOrder = 2，位于玻璃背壁与前壁之间，透过透明玻璃正面 100% 清晰可见！）
        const bubbleGeom = new THREE.SphereGeometry(0.024, 12, 10);
        const bubbleUniforms: GlassUniforms = {
            uCenterAlpha: { value: 0.22 },
            uEdgeAlpha: { value: 0.92 },
            uRimTint: { value: new THREE.Color("#e6f8ff") },
            uIsLight: { value: 0 },
            uBackWallMode: { value: 0 },
        };
        const bubbleMat = createFresnelGlassMaterial(bubbleUniforms, THREE.FrontSide);
        bubbleMat.roughness = 0.05;
        bubbleMat.emissive.set("#d8f3ff");
        bubbleMat.emissiveIntensity = 0.45;
        const bubbleGroup = new THREE.Group();
        bubbleGroup.visible = false;
        bubbleGroup.renderOrder = 2;

        subjectGroup.add(goldRimMesh, glassBackMesh, bubbleGroup, mesh, edgeLines, dropletGroup);
        currentGeometryKey = "letter:extrude";
        populateDecorations("letter", "extrude", dropletGroup, bubbleGroup, dropletGeom, dropletMat, bubbleGeom, bubbleMat);

        let refLoadVersion = 0;

        const render = () => {
            if (!renderer || disposed) return;
            const width = viewport.clientWidth;
            const height = viewport.clientHeight;
            if (!width || !height) return;
            const dpr = Math.min(window.devicePixelRatio || 1, 2);
            if (renderer.getPixelRatio() !== dpr) renderer.setPixelRatio(dpr);
            const size = renderer.getSize(new THREE.Vector2());
            if (size.x !== width || size.y !== height) {
                renderer.setSize(width, height, false);
                const aspect = width / height;
                camera.aspect = aspect;
                const nextFit = aspect < 1 ? Math.min(1.55, 1 / Math.max(0.62, aspect)) : 1;
                if (Math.abs(nextFit - lastAspectFit) > 0.01) {
                    const ratio = nextFit / lastAspectFit;
                    camera.position.multiplyScalar(ratio);
                    if (controls) {
                        controls.minDistance = 2.6 * nextFit;
                        controls.maxDistance = 6.2 * nextFit;
                    }
                    lastAspectFit = nextFit;
                }
                camera.updateProjectionMatrix();
            }
            backdropWall.quaternion.copy(camera.quaternion);
            const wallDir = new THREE.Vector3(0, 0, -1).applyQuaternion(camera.quaternion);
            backdropWall.position.copy(wallDir.multiplyScalar(3.4));
            controls?.update();
            renderer.render(scene, camera);
        };

        const scheduleRender = createRenderScheduler(render);

        const getCachedSpecial = (
            key: string,
            builder: () => { bump?: THREE.CanvasTexture; color?: THREE.CanvasTexture; emissive?: THREE.CanvasTexture },
        ) => {
            let entry = patternCache.get(key);
            if (!entry) {
                entry = builder();
                patternCache.set(key, entry);
            }
            return entry;
        };

        const applyMaterialState = () => {
            if (disposed) return;
            const current = propsRef.current;
            const presetMeta = materialPresets.find((item) => item.id === current.presetId);
            const pbr = presetMeta?.pbr ?? FALLBACK_PBR;
            const fx = new Set(current.effects || []);
            const isLightStudio = current.background === "studioLight";
            const isDarkStudio = current.background === "studioDark";
            const isTransparentBg = current.background === "transparent";

            // 1. 切换几何体并同步更新全部子层
            const geomKey = `${current.shape}:${current.depth}`;
            if (geomKey !== currentGeometryKey) {
                const nextGeom = createGeometryFor(current.shape, current.depth);
                mesh.geometry.dispose();
                mesh.geometry = nextGeom;
                glassBackMesh.geometry = nextGeom;
                goldRimMesh.geometry = nextGeom;
                edgeLines.geometry.dispose();
                edgeLines.geometry = new THREE.EdgesGeometry(nextGeom, 28);
                populateDecorations(current.shape, current.depth, dropletGroup, bubbleGroup, dropletGeom, dropletMat, bubbleGeom, bubbleMat);
                currentGeometryKey = geomKey;
            }

            // 2. 场景内真实折射背墙
            backdropWallMat.map = isLightStudio
                ? lightBackdropTex
                : isTransparentBg
                  ? checkerBackdropTex
                  : darkBackdropTex;
            backdropWallMat.needsUpdate = true;

            const useRefAlbedo = Boolean(current.referenceUrl && current.refMode === "material" && refColorTex);
            const hasTint = /^#[\da-f]{6}$/i.test(current.tint || "");
            const isHolo = !useRefAlbedo && current.presetId === "hologram";
            const isNeon = !useRefAlbedo && current.presetId === "neon";
            const isGlassLike = !useRefAlbedo && (pbr.transmission ?? 0) > 0.3;

            let resolvedRoughness =
                current.gloss !== undefined ? THREE.MathUtils.clamp(1 - current.gloss / 100, 0.02, 0.96) : pbr.roughness;
            if (fx.has("frost")) {
                resolvedRoughness = Math.min(0.92, resolvedRoughness + 0.24);
            }

            // 3. 分流渲染：真·菲涅尔光学玻璃 vs 实体 PBR 材质
            if (isGlassLike) {
                mesh.material = glassFrontMat;
                glassBackMesh.visible = true;

                const tintColor = new THREE.Color(hasTint ? current.tint! : pbr.color);
                // 不同透光材质的物理通透度精确分级：晶透玻璃最透(0.11)，冰雕(0.22)，琥珀(0.26)，磨砂亚克力(0.38)，翡翠(0.56)
                const baseCenterAlpha =
                    current.presetId === "glass"
                        ? 0.11
                        : current.presetId === "ice"
                          ? 0.22
                          : current.presetId === "amber"
                            ? 0.26
                            : current.presetId === "acrylic"
                              ? 0.38
                              : 0.56;
                const frostedBoost = fx.has("frost") ? 0.14 : 0;

                // 正面体色极浅高透，真正色彩由菲涅尔边缘折光与背壁呈现（彻底告别塑料感！）
                const paleGlassColor = new THREE.Color("#ffffff").lerp(tintColor, current.presetId === "jade" ? 0.65 : 0.34);
                glassFrontMat.color.copy(paleGlassColor);
                glassFrontMat.metalness = current.metalness !== undefined ? THREE.MathUtils.clamp(current.metalness / 100, 0, 0.85) : 0.08;
                glassFrontMat.roughness = resolvedRoughness;
                glassFrontMat.clearcoat = 1.0;
                glassFrontMat.clearcoatRoughness = Math.max(0.02, resolvedRoughness * 0.3);
                glassFrontMat.emissive.copy(tintColor);
                glassFrontMat.emissiveIntensity = isLightStudio ? 0.06 : 0.22;

                glassFrontUniforms.uCenterAlpha.value = Math.min(0.75, baseCenterAlpha + frostedBoost);
                glassFrontUniforms.uEdgeAlpha.value = isLightStudio ? 0.88 : 0.95;
                glassFrontUniforms.uRimTint.value.copy(tintColor);
                glassFrontUniforms.uIsLight.value = isLightStudio ? 1 : 0;

                // 背壁内折光层：透出玻璃另一侧倒角与内部通透厚度
                glassBackMat.color.copy(tintColor);
                glassBackMat.roughness = Math.min(0.4, resolvedRoughness + 0.06);
                glassBackMat.emissive.copy(tintColor);
                glassBackMat.emissiveIntensity = isLightStudio ? 0.1 : 0.36;
                glassBackUniforms.uCenterAlpha.value = Math.min(0.42, baseCenterAlpha * 0.65);
                glassBackUniforms.uEdgeAlpha.value = isLightStudio ? 0.52 : 0.72;
                glassBackUniforms.uRimTint.value.copy(tintColor);
                glassBackUniforms.uIsLight.value = isLightStudio ? 1 : 0;

                // 冰雕/琥珀/翡翠保留微凹凸纹理
                const pattern: AiMaterialPattern = pbr.pattern || "none";
                if (pattern !== "none") {
                    const cached = getCachedSpecial(`pattern:${pattern}`, () => createProceduralPattern(pattern));
                    glassFrontMat.bumpMap = cached.bump ?? null;
                    glassFrontMat.bumpScale = pbr.bumpScale ?? 0.025;
                } else {
                    glassFrontMat.bumpMap = null;
                    glassFrontMat.bumpScale = 0;
                }

                // 玻璃锐利光学内折线（暗底发冰蓝水晶光、白底呈清冷冰蓝棱线）
                edgeLines.visible = current.shape === "letter";
                edgeMatColorUpdate(glassEdgeMat, tintColor, isLightStudio);

                // 底座焦散光影：暗底透出淡淡染色焦散光，白底柔和浅影
                shadowDisc.visible = !current.compact;
                shadowDiscMat.color.copy(isLightStudio ? new THREE.Color("#2b3a4a") : tintColor);
                shadowDiscMat.opacity = isLightStudio ? 0.16 : 0.32;

                // 气泡与水珠配色自动呼应玻璃色调！
                dropletUniforms.uRimTint.value.copy(isLightStudio ? tintColor.clone().multiplyScalar(0.55) : tintColor.clone().lerp(new THREE.Color("#ffffff"), 0.7));
                dropletUniforms.uIsLight.value = isLightStudio ? 1 : 0;
                bubbleUniforms.uRimTint.value.copy(tintColor.clone().lerp(new THREE.Color("#ffffff"), 0.65));
                bubbleUniforms.uIsLight.value = isLightStudio ? 1 : 0;
                bubbleMat.emissive.copy(isLightStudio ? tintColor.clone().multiplyScalar(0.6) : tintColor.clone().lerp(new THREE.Color("#ffffff"), 0.6));
                bubbleMat.emissiveIntensity = isLightStudio ? 0.25 : 0.55;
            } else {
                mesh.material = opaqueMaterial;
                glassBackMesh.visible = false;
                edgeLines.visible = false;

                shadowDisc.visible = !current.compact;
                shadowDiscMat.color.set("#000000");
                shadowDiscMat.opacity = isLightStudio ? 0.14 : 0.36;

                const baseHex = hasTint ? current.tint! : useRefAlbedo || isHolo ? "#ffffff" : pbr.color;
                opaqueMaterial.color.set(baseHex);

                const defaultMetal = isHolo ? 0.42 : useRefAlbedo && !presetMeta ? 0.25 : pbr.metalness;
                opaqueMaterial.metalness =
                    current.metalness !== undefined ? THREE.MathUtils.clamp(current.metalness / 100, 0, 1) : defaultMetal;
                opaqueMaterial.roughness = resolvedRoughness;

                const baseClearcoat = pbr.clearcoat ?? 0;
                opaqueMaterial.clearcoat = fx.has("droplets")
                    ? Math.max(baseClearcoat, 0.92)
                    : current.gloss !== undefined
                      ? Math.max(baseClearcoat * 0.4, (current.gloss / 100) * 0.9)
                      : baseClearcoat;
                opaqueMaterial.clearcoatRoughness = Math.max(0.02, resolvedRoughness * 0.35);
                opaqueMaterial.iridescence = isHolo ? 1.0 : (pbr.iridescence ?? 0);
                opaqueMaterial.iridescenceIOR = 1.32;
                opaqueMaterial.iridescenceThicknessRange = [180, 620];
                opaqueMaterial.sheen = pbr.sheen ?? 0;
                if (pbr.sheenColor) {
                    opaqueMaterial.sheenColor.set(hasTint ? current.tint! : pbr.sheenColor);
                }

                opaqueMaterial.emissiveMap = null;
                if (isHolo) {
                    const holoTex = getCachedSpecial("special:hologram", createHologramTextures);
                    opaqueMaterial.emissive.set("#ffffff");
                    opaqueMaterial.emissiveMap = holoTex.emissive ?? null;
                    opaqueMaterial.emissiveIntensity = isLightStudio ? 0.18 : 0.28;
                } else if (isNeon) {
                    const neonTex = getCachedSpecial("special:neon", createNeonTextures);
                    opaqueMaterial.emissive.set(hasTint ? current.tint! : "#ffffff");
                    opaqueMaterial.emissiveMap = neonTex.emissive ?? null;
                    opaqueMaterial.emissiveIntensity = 1.15;
                } else if (fx.has("rimGlow")) {
                    opaqueMaterial.emissive.set(hasTint ? current.tint! : pbr.emissive || "#38bdf8");
                    opaqueMaterial.emissiveIntensity = 0.38;
                } else {
                    opaqueMaterial.emissive.set("#000000");
                    opaqueMaterial.emissiveIntensity = 0;
                }

                if (useRefAlbedo && refColorTex) {
                    opaqueMaterial.map = refColorTex;
                    opaqueMaterial.bumpMap = refBumpTex ?? null;
                    opaqueMaterial.bumpScale = 0.036;
                } else if (isHolo) {
                    const holoTex = getCachedSpecial("special:hologram", createHologramTextures);
                    opaqueMaterial.map = holoTex.color ?? null;
                    opaqueMaterial.bumpMap = null;
                    opaqueMaterial.bumpScale = 0;
                } else if (isNeon) {
                    const neonTex = getCachedSpecial("special:neon", createNeonTextures);
                    opaqueMaterial.map = neonTex.color ?? null;
                    opaqueMaterial.bumpMap = null;
                    opaqueMaterial.bumpScale = 0;
                } else {
                    const pattern: AiMaterialPattern = pbr.pattern || "none";
                    if (pattern !== "none") {
                        const cached = getCachedSpecial(`pattern:${pattern}`, () => createProceduralPattern(pattern));
                        opaqueMaterial.map = cached.color ?? null;
                        opaqueMaterial.bumpMap = cached.bump ?? null;
                        opaqueMaterial.bumpScale = (pbr.bumpScale ?? 0.028) + (fx.has("wear") ? 0.022 : 0);
                    } else {
                        opaqueMaterial.map = null;
                        opaqueMaterial.bumpMap = fx.has("wear")
                            ? getCachedSpecial("pattern:stone", () => createProceduralPattern("stone")).bump ?? null
                            : null;
                        opaqueMaterial.bumpScale = fx.has("wear") ? 0.022 : 0;
                    }
                }

                dropletUniforms.uRimTint.value.set(isLightStudio ? "#7c8ca0" : "#e8f4ff");
                dropletUniforms.uIsLight.value = isLightStudio ? 1 : 0;
            }

            // 4. 工艺特效：24K 金边倒角轮廓壳 + 实体透明水珠 + 体内悬浮微气泡
            goldRimMesh.visible = fx.has("goldTrim");
            dropletGroup.visible = fx.has("droplets");
            bubbleGroup.visible = fx.has("bubbles");

            // 5. 棚拍灯光色温联动
            if (isHolo) {
                fillLight.color.set("#b9e7ff");
                fillLight.intensity = 1.45;
                rimLight.color.set("#f49be6");
                rimLight.intensity = 2.0;
            } else if (isNeon) {
                fillLight.color.set("#f472b6");
                fillLight.intensity = 2.0;
                rimLight.color.set("#22d3ee");
                rimLight.intensity = 2.6;
            } else if (fx.has("rimGlow")) {
                fillLight.color.set("#e0eeff");
                fillLight.intensity = 1.4;
                rimLight.color.set(hasTint ? current.tint! : "#38bdf8");
                rimLight.intensity = 2.6;
            } else if (fx.has("goldTrim") || current.presetId === "lacquer" || current.presetId === "obsidian") {
                fillLight.color.set("#fff4dc");
                fillLight.intensity = 1.5;
                rimLight.color.set("#ffd166");
                rimLight.intensity = 2.5;
            } else {
                fillLight.color.set("#e6f0ff");
                fillLight.intensity = isLightStudio ? 1.5 : 1.35;
                rimLight.color.set("#ffffff");
                rimLight.intensity = isGlassLike ? 2.5 : 1.9;
            }

            // 6. 环境反射贴图路由
            let activeEnv: THREE.Texture | null = studioLightEnvRT?.texture ?? null;
            if (current.referenceUrl && current.refMode === "kv" && kvEnvRT) {
                activeEnv = kvEnvRT.texture;
                opaqueMaterial.envMapIntensity = 1.8;
                glassFrontMat.envMapIntensity = 2.0;
            } else if (isHolo && holoEnvRT) {
                activeEnv = holoEnvRT.texture;
                opaqueMaterial.envMapIntensity = isLightStudio ? 1.55 : 1.85;
            } else if (isGlassLike && glassEnvRT) {
                activeEnv = glassEnvRT.texture;
                glassFrontMat.envMapIntensity = isLightStudio ? 1.85 : 2.3;
                glassBackMat.envMapIntensity = 1.6;
            } else if (isDarkStudio && studioDarkEnvRT) {
                activeEnv = studioDarkEnvRT.texture;
                opaqueMaterial.envMapIntensity = 1.75;
            } else {
                activeEnv = studioLightEnvRT?.texture ?? null;
                opaqueMaterial.envMapIntensity = isLightStudio ? 1.8 : 1.65;
            }
            scene.environment = activeEnv;
            opaqueMaterial.needsUpdate = true;
            glassFrontMat.needsUpdate = true;
            glassBackMat.needsUpdate = true;

            scheduleRender();
        };

        const loadReferenceTextures = () => {
            const current = propsRef.current;
            const url = (current.referenceUrl || "").trim();
            const mode = current.refMode;
            refLoadVersion += 1;
            const version = refLoadVersion;

            if (!url) {
                refColorTex?.dispose();
                refColorTex = undefined;
                refBumpTex?.dispose();
                refBumpTex = undefined;
                kvEnvRT?.dispose();
                kvEnvRT = undefined;
                applyMaterialState();
                return;
            }

            const img = new Image();
            img.crossOrigin = "anonymous";
            img.onload = () => {
                if (disposed || version !== refLoadVersion || !pmrem) return;
                if (mode === "kv") {
                    const envCanvas = buildKvEnvironmentCanvas(img);
                    const equirect = new THREE.CanvasTexture(envCanvas);
                    equirect.mapping = THREE.EquirectangularReflectionMapping;
                    equirect.colorSpace = THREE.SRGBColorSpace;
                    const nextRT = pmrem.fromEquirectangular(equirect);
                    equirect.dispose();
                    kvEnvRT?.dispose();
                    kvEnvRT = nextRT;
                } else {
                    const colorTex = new THREE.Texture(img);
                    colorTex.colorSpace = THREE.SRGBColorSpace;
                    colorTex.wrapS = THREE.RepeatWrapping;
                    colorTex.wrapT = THREE.RepeatWrapping;
                    colorTex.needsUpdate = true;
                    const bumpTex = buildBumpFromImage(img);
                    refColorTex?.dispose();
                    refBumpTex?.dispose();
                    refColorTex = colorTex;
                    refBumpTex = bumpTex;
                }
                applyMaterialState();
            };
            img.onerror = () => {
                if (!disposed && version === refLoadVersion) applyMaterialState();
            };
            img.src = url;
        };

        syncRef.current = applyMaterialState;
        syncRefTextureRef.current = loadReferenceTextures;

        try {
            renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: "high-performance" });
            renderer.toneMapping = THREE.ACESFilmicToneMapping;
            renderer.toneMappingExposure = 1.16;
            renderer.outputColorSpace = THREE.SRGBColorSpace;
            pmrem = new THREE.PMREMGenerator(renderer);
            pmrem.compileEquirectangularShader();

            const makeEnv = (c: HTMLCanvasElement) => {
                const tex = new THREE.CanvasTexture(c);
                tex.mapping = THREE.EquirectangularReflectionMapping;
                tex.colorSpace = THREE.SRGBColorSpace;
                const rt = pmrem!.fromEquirectangular(tex);
                tex.dispose();
                return rt;
            };

            studioLightEnvRT = makeEnv(createBrightCommercialHdriCanvas());
            studioDarkEnvRT = makeEnv(createContrastStudioHdriCanvas());
            holoEnvRT = makeEnv(createHologramHdriCanvas());
            glassEnvRT = makeEnv(createGlassBlackFlagHdriCanvas());
            scene.environment = studioLightEnvRT.texture;

            controls = new OrbitControls(camera, canvas);
            controls.enablePan = false;
            controls.enableDamping = false;
            controls.enableZoom = !props.compact;
            controls.minDistance = 2.5;
            controls.maxDistance = 6.0;
            controls.rotateSpeed = 0.85;
            controls.addEventListener("change", scheduleRender);
        } catch {
            setUnavailable(true);
            return;
        }

        const stopResize = observeStageSize(viewport, scheduleRender);
        applyMaterialState();
        loadReferenceTextures();

        return () => {
            disposed = true;
            syncRef.current = null;
            syncRefTextureRef.current = null;
            stopResize();
            controls?.dispose();
            mesh.geometry.dispose();
            opaqueMaterial.dispose();
            glassFrontMat.dispose();
            glassBackMat.dispose();
            goldRimMat.dispose();
            edgeLines.geometry.dispose();
            glassEdgeMat.dispose();
            dropletGeom.dispose();
            dropletMat.dispose();
            bubbleGeom.dispose();
            bubbleMat.dispose();
            backdropWall.geometry.dispose();
            backdropWallMat.dispose();
            darkBackdropTex.dispose();
            lightBackdropTex.dispose();
            checkerBackdropTex.dispose();
            shadowDisc.geometry.dispose();
            shadowDiscMat.dispose();
            shadowDiscTex.dispose();
            refColorTex?.dispose();
            refBumpTex?.dispose();
            studioLightEnvRT?.dispose();
            studioDarkEnvRT?.dispose();
            holoEnvRT?.dispose();
            glassEnvRT?.dispose();
            kvEnvRT?.dispose();
            for (const entry of patternCache.values()) {
                entry.bump?.dispose();
                entry.color?.dispose();
                entry.emissive?.dispose();
            }
            patternCache.clear();
            pmrem?.dispose();
            renderer?.dispose();
        };
    }, [props.compact]);

    useEffect(() => {
        syncRef.current?.();
    }, [props.presetId, props.shape, props.depth, props.gloss, props.metalness, props.tint, props.effects, props.background, props.refMode]);

    useEffect(() => {
        syncRefTextureRef.current?.();
    }, [props.referenceUrl, props.refMode]);

    if (unavailable) {
        const preset = materialPresets.find((item) => item.id === props.presetId);
        return (
            <div className="flex h-full w-full items-center justify-center">
                <span
                    className="block rounded-full"
                    style={{
                        width: props.compact ? 84 : 156,
                        height: props.compact ? 84 : 156,
                        background: preset?.swatch.base || "radial-gradient(circle at 30% 25%, #fff, #7b8794, #1b1e24)",
                        boxShadow: "inset -6px -8px 18px rgba(0,0,0,0.45), 0 18px 36px rgba(0,0,0,0.45)",
                    }}
                />
            </div>
        );
    }

    return (
        <div ref={viewportRef} className="relative h-full w-full cursor-grab select-none active:cursor-grabbing">
            <canvas ref={canvasRef} className="block h-full w-full" />
        </div>
    );
}

/**
 * 物理菲涅尔光学透明着色器（基于 MeshPhysicalMaterial 注入 Fresnel 透明与边缘折射高光）：
 * - 正面垂直视角高度透明（中心直接看穿背后棋盘/柔光墙与内部悬浮气泡）；
 * - 斜切倒角与掠射边壁呈现高亮厚玻璃菲涅尔折射壁与强镜面高光；
 * - 彻底告别实心不透明塑料感，且兼容任意自定义改色与纯白/纯黑/透明底三背景。
 */
function createFresnelGlassMaterial(uniforms: GlassUniforms, side: THREE.Side): THREE.MeshPhysicalMaterial {
    const mat = new THREE.MeshPhysicalMaterial({
        color: new THREE.Color("#eef8ff"),
        metalness: 0.08,
        roughness: 0.04,
        clearcoat: 1.0,
        clearcoatRoughness: 0.03,
        transparent: true,
        opacity: 1.0,
        depthWrite: false,
        side,
        envMapIntensity: 2.0,
    });
    mat.onBeforeCompile = (shader) => {
        shader.uniforms.uCenterAlpha = uniforms.uCenterAlpha;
        shader.uniforms.uEdgeAlpha = uniforms.uEdgeAlpha;
        shader.uniforms.uRimTint = uniforms.uRimTint;
        shader.uniforms.uIsLight = uniforms.uIsLight;
        shader.uniforms.uBackWallMode = uniforms.uBackWallMode;

        shader.fragmentShader =
            `uniform float uCenterAlpha;\nuniform float uEdgeAlpha;\nuniform vec3 uRimTint;\nuniform float uIsLight;\nuniform float uBackWallMode;\n` +
            shader.fragmentShader.replace(
                "#include <opaque_fragment>",
                `
                vec3 fNormal = normalize( vNormal );
                vec3 fView = normalize( vViewPosition );
                float ndotv = abs( dot( fNormal, fView ) );
                float fresnel = pow( 1.0 - clamp( ndotv, 0.0, 1.0 ), 1.85 );
                float specLum = max( outgoingLight.r, max( outgoingLight.g, outgoingLight.b ) );
                float glassAlpha = clamp( mix( uCenterAlpha, uEdgeAlpha, fresnel ) + clamp( specLum * 0.24, 0.0, 0.42 ), 0.06, 0.96 );
                vec3 rimGlow = uIsLight > 0.5
                    ? mix( uRimTint * 0.58, vec3( 1.0 ), 0.22 * specLum )
                    : mix( uRimTint * 1.45, vec3( 1.0 ), 0.35 * fresnel );
                outgoingLight = mix( outgoingLight, rimGlow, fresnel * ( uBackWallMode > 0.5 ? 0.65 : 0.58 ) );
                diffuseColor.a = glassAlpha;
                #include <opaque_fragment>
                `,
            );
    };
    mat.customProgramCacheKey = () => `fresnel-glass-v1-${side}`;
    return mat;
}

function edgeMatColorUpdate(edgeMat: THREE.LineBasicMaterial, tintColor: THREE.Color, isLightStudio: boolean) {
    if (isLightStudio) {
        edgeMat.color.copy(tintColor).multiplyScalar(0.55);
        edgeMat.opacity = 0.52;
    } else {
        edgeMat.color.copy(tintColor).lerp(new THREE.Color("#ffffff"), 0.52);
        edgeMat.opacity = 0.68;
    }
}

/** 根据几何体在表面分布真实的 3D 凝露水珠与体内悬浮微气泡 */
function populateDecorations(
    shape: MaterialPreviewShape,
    depth: AiMaterialDepth,
    dropletGroup: THREE.Group,
    bubbleGroup: THREE.Group,
    dropletGeom: THREE.BufferGeometry,
    dropletMat: THREE.Material,
    bubbleGeom: THREE.BufferGeometry,
    bubbleMat: THREE.Material,
) {
    dropletGroup.clear();
    bubbleGroup.clear();

    if (shape === "letter") {
        const halfZ =
            (depth === "flat" ? 0.04 : depth === "emboss" ? 0.14 : depth === "inflate" ? 0.24 : 0.38) / 2 +
            (depth === "flat" ? 0.018 : depth === "emboss" ? 0.046 : depth === "inflate" ? 0.14 : 0.075);

        const letterPts: Array<[number, number, number]> = [
            [-0.08, 0.56, 1.1],
            [0.09, 0.44, 0.8],
            [-0.24, 0.16, 0.95],
            [-0.36, -0.08, 1.2],
            [-0.48, -0.44, 0.85],
            [-0.56, -0.62, 1.05],
            [0.24, 0.12, 1.1],
            [0.34, -0.14, 0.82],
            [0.44, -0.38, 1.18],
            [0.54, -0.6, 0.9],
            [-0.14, -0.24, 1.0],
            [0.04, -0.26, 0.78],
            [0.18, -0.22, 1.05],
            [-0.3, -0.3, 0.75],
            [0.3, -0.32, 0.86],
            [-0.18, 0.32, 0.88],
            [0.18, 0.28, 0.96],
            [-0.42, -0.24, 1.08],
            [0.42, -0.24, 0.8],
        ];
        for (let i = 0; i < letterPts.length; i += 1) {
            const [x, y, s] = letterPts[i];
            const drop = new THREE.Mesh(dropletGeom, dropletMat);
            drop.position.set(x, y, halfZ + 0.004);
            drop.scale.set(s, s * 1.15, s * 0.52);
            drop.renderOrder = 5;
            dropletGroup.add(drop);

            const bub = new THREE.Mesh(bubbleGeom, bubbleMat);
            const zOff = (((i * 37) % 10) / 10 - 0.5) * halfZ * 0.9;
            bub.position.set(x * 0.95, y * 0.95, zOff);
            bub.scale.setScalar(0.75 + (s - 0.7) * 0.95);
            bub.renderOrder = 2;
            bubbleGroup.add(bub);
        }
    } else {
        const radius = depth === "inflate" ? 0.98 : 0.92;
        for (let i = 0; i < 26; i += 1) {
            const phi = Math.acos(1 - (2 * (i + 0.5)) / 26);
            const theta = Math.PI * (1 + Math.sqrt(5)) * i;
            const nx = Math.sin(phi) * Math.cos(theta);
            const ny = Math.cos(phi);
            const nz = Math.sin(phi) * Math.sin(theta);
            const s = 0.75 + ((i * 29) % 10) * 0.06;
            const drop = new THREE.Mesh(dropletGeom, dropletMat);
            drop.position.set(nx * radius, ny * radius, nz * radius);
            drop.scale.setScalar(s);
            drop.renderOrder = 5;
            dropletGroup.add(drop);

            const rIn = radius * (0.28 + ((i * 17) % 10) * 0.048);
            const bub = new THREE.Mesh(bubbleGeom, bubbleMat);
            bub.position.set(nx * rIn, ny * rIn, nz * rIn);
            bub.scale.setScalar(0.8 + ((i * 19) % 10) * 0.065);
            bub.renderOrder = 2;
            bubbleGroup.add(bub);
        }
    }
}

/** 构造立体字母 A / 材质球几何体 */
function createGeometryFor(shape: MaterialPreviewShape, depth: AiMaterialDepth): THREE.BufferGeometry {
    if (shape === "letter") {
        const a = new THREE.Shape();
        a.moveTo(-0.17, 0.74);
        a.lineTo(0.17, 0.74);
        a.lineTo(0.74, -0.74);
        a.lineTo(0.41, -0.74);
        a.lineTo(0.28, -0.37);
        a.lineTo(-0.28, -0.37);
        a.lineTo(-0.41, -0.74);
        a.lineTo(-0.74, -0.74);
        a.closePath();

        const hole = new THREE.Path();
        hole.moveTo(0, 0.34);
        hole.lineTo(-0.18, -0.11);
        hole.lineTo(0.18, -0.11);
        hole.closePath();
        a.holes.push(hole);

        const extrudeDepth = depth === "flat" ? 0.04 : depth === "emboss" ? 0.14 : depth === "inflate" ? 0.24 : 0.38;
        const bevelSize = depth === "flat" ? 0.018 : depth === "emboss" ? 0.044 : depth === "inflate" ? 0.098 : 0.065;
        const bevelThickness = depth === "flat" ? 0.018 : depth === "emboss" ? 0.046 : depth === "inflate" ? 0.155 : 0.078;
        const g = new THREE.ExtrudeGeometry(a, {
            depth: extrudeDepth,
            bevelEnabled: true,
            bevelSegments: depth === "inflate" ? 12 : 8,
            steps: 1,
            bevelSize,
            bevelThickness,
            curveSegments: 24,
        });
        g.center();
        g.computeBoundingBox();
        const bb = g.boundingBox;
        const pos = g.getAttribute("position");
        const uv = g.getAttribute("uv");
        if (bb && pos && uv) {
            const spanX = Math.max(0.001, bb.max.x - bb.min.x);
            const spanY = Math.max(0.001, bb.max.y - bb.min.y);
            for (let i = 0; i < pos.count; i += 1) {
                const u = (pos.getX(i) - bb.min.x) / spanX;
                const v = (pos.getY(i) - bb.min.y) / spanY;
                uv.setXY(i, u, v);
            }
            uv.needsUpdate = true;
        }
        return g;
    }
    const radius = depth === "inflate" ? 0.98 : 0.92;
    return new THREE.SphereGeometry(radius, 64, 48);
}

/** 场景内真实 3D 影棚折射背墙贴图 */
function createStudioWallTexture(mode: "dark" | "light" | "checker"): THREE.CanvasTexture {
    const size = 512;
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d")!;

    if (mode === "light") {
        const g = ctx.createRadialGradient(256, 220, 40, 256, 256, 360);
        g.addColorStop(0, "#ffffff");
        g.addColorStop(0.62, "#eef1f5");
        g.addColorStop(1, "#dde2ea");
        ctx.fillStyle = g;
        ctx.fillRect(0, 0, size, size);
        ctx.strokeStyle = "rgba(110, 132, 162, 0.16)";
        ctx.lineWidth = 10;
        for (let i = -256; i < 768; i += 64) {
            ctx.beginPath();
            ctx.moveTo(i, 0);
            ctx.lineTo(i + 220, size);
            ctx.stroke();
        }
    } else if (mode === "checker") {
        const step = 28;
        for (let y = 0; y < size; y += step) {
            for (let x = 0; x < size; x += step) {
                const even = ((x + y) / step) % 2 === 0;
                ctx.fillStyle = even ? "#252933" : "#171a22";
                ctx.fillRect(x, y, step, step);
            }
        }
        const glow = ctx.createRadialGradient(256, 230, 16, 256, 240, 240);
        glow.addColorStop(0, "rgba(190, 220, 255, 0.14)");
        glow.addColorStop(1, "rgba(0, 0, 0, 0.25)");
        ctx.fillStyle = glow;
        ctx.fillRect(0, 0, size, size);
    } else {
        const g = ctx.createRadialGradient(256, 220, 20, 256, 256, 340);
        g.addColorStop(0, "#2c313e");
        g.addColorStop(0.55, "#15171e");
        g.addColorStop(1, "#090a0d");
        ctx.fillStyle = g;
        ctx.fillRect(0, 0, size, size);
        const bar = ctx.createLinearGradient(140, 0, 372, 0);
        bar.addColorStop(0, "rgba(255,255,255,0)");
        bar.addColorStop(0.5, "rgba(210,232,255,0.16)");
        bar.addColorStop(1, "rgba(255,255,255,0)");
        ctx.fillStyle = bar;
        ctx.fillRect(140, 0, 232, size);
    }

    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.needsUpdate = true;
    return tex;
}

function createBrightCommercialHdriCanvas(): HTMLCanvasElement {
    const canvas = document.createElement("canvas");
    canvas.width = 512;
    canvas.height = 256;
    const ctx = canvas.getContext("2d")!;

    const bg = ctx.createLinearGradient(0, 0, 0, 256);
    bg.addColorStop(0, "#eef3fa");
    bg.addColorStop(0.32, "#ffffff");
    bg.addColorStop(0.5, "#cfd7e3");
    bg.addColorStop(0.56, "#464d5b");
    bg.addColorStop(0.68, "#7e8796");
    bg.addColorStop(1, "#cbd2dc");
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, 512, 256);

    ctx.fillStyle = "#ffffff";
    ctx.fillRect(36, 22, 118, 92);
    ctx.fillRect(216, 16, 132, 98);
    ctx.fillRect(394, 34, 82, 86);

    ctx.fillStyle = "rgba(32, 37, 48, 0.72)";
    ctx.fillRect(168, 44, 34, 96);
    ctx.fillRect(356, 48, 28, 92);

    const topBox = ctx.createRadialGradient(256, 32, 10, 256, 32, 160);
    topBox.addColorStop(0, "rgba(255, 253, 246, 1)");
    topBox.addColorStop(1, "rgba(255, 253, 246, 0)");
    ctx.fillStyle = topBox;
    ctx.fillRect(60, 0, 392, 130);

    return canvas;
}

function createContrastStudioHdriCanvas(): HTMLCanvasElement {
    const canvas = document.createElement("canvas");
    canvas.width = 512;
    canvas.height = 256;
    const ctx = canvas.getContext("2d")!;

    const bg = ctx.createLinearGradient(0, 0, 0, 256);
    bg.addColorStop(0, "#3a4050");
    bg.addColorStop(0.45, "#5c6475");
    bg.addColorStop(0.54, "#1e222b");
    bg.addColorStop(1, "#2a2f3a");
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, 512, 256);

    ctx.fillStyle = "rgba(255, 255, 255, 0.98)";
    ctx.fillRect(54, 24, 102, 104);
    ctx.fillRect(218, 18, 120, 96);
    ctx.fillStyle = "rgba(255, 232, 198, 0.92)";
    ctx.fillRect(382, 38, 76, 108);

    const horizon = ctx.createLinearGradient(0, 126, 0, 170);
    horizon.addColorStop(0, "rgba(255,255,255,0)");
    horizon.addColorStop(0.5, "rgba(225,234,248,0.68)");
    horizon.addColorStop(1, "rgba(255,255,255,0)");
    ctx.fillStyle = horizon;
    ctx.fillRect(0, 126, 512, 44);

    return canvas;
}

function createHologramHdriCanvas(): HTMLCanvasElement {
    const canvas = document.createElement("canvas");
    canvas.width = 512;
    canvas.height = 256;
    const ctx = canvas.getContext("2d")!;

    const grad = ctx.createLinearGradient(0, 0, 512, 256);
    grad.addColorStop(0.0, "#c8f4ff");
    grad.addColorStop(0.18, "#67e8f9");
    grad.addColorStop(0.34, "#f4f7fb");
    grad.addColorStop(0.48, "#f49be6");
    grad.addColorStop(0.64, "#a78bfa");
    grad.addColorStop(0.78, "#fde68a");
    grad.addColorStop(0.9, "#7dd3fc");
    grad.addColorStop(1.0, "#e9d5ff");
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 512, 256);

    ctx.fillStyle = "rgba(255,255,255,0.92)";
    ctx.fillRect(68, 22, 76, 86);
    ctx.fillRect(284, 18, 92, 92);
    ctx.fillStyle = "rgba(42, 58, 98, 0.78)";
    ctx.fillRect(166, 36, 38, 152);
    ctx.fillRect(398, 36, 42, 152);
    ctx.fillStyle = "rgba(30, 41, 74, 0.62)";
    ctx.fillRect(0, 176, 512, 34);

    return canvas;
}

function createGlassBlackFlagHdriCanvas(): HTMLCanvasElement {
    const canvas = document.createElement("canvas");
    canvas.width = 512;
    canvas.height = 256;
    const ctx = canvas.getContext("2d")!;

    const bg = ctx.createLinearGradient(0, 0, 0, 256);
    bg.addColorStop(0, "#cfe4f7");
    bg.addColorStop(0.35, "#eef6fe");
    bg.addColorStop(0.54, "#243449");
    bg.addColorStop(0.74, "#6782a1");
    bg.addColorStop(1, "#a8bfd8");
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, 512, 256);

    ctx.fillStyle = "rgba(12, 20, 34, 0.95)";
    ctx.fillRect(108, 24, 56, 182);
    ctx.fillRect(344, 24, 56, 182);
    ctx.fillStyle = "rgba(20, 32, 52, 0.82)";
    ctx.fillRect(0, 142, 512, 28);

    ctx.fillStyle = "#ffffff";
    ctx.fillRect(38, 18, 46, 124);
    ctx.fillRect(228, 14, 56, 114);
    ctx.fillRect(426, 20, 44, 122);

    return canvas;
}

function createHologramTextures(): { color: THREE.CanvasTexture; emissive: THREE.CanvasTexture } {
    const size = 256;
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d")!;

    const base = ctx.createLinearGradient(0, 0, size, size);
    base.addColorStop(0.0, "#a5f3fc");
    base.addColorStop(0.18, "#67e8f9");
    base.addColorStop(0.36, "#e8eef8");
    base.addColorStop(0.52, "#f48fd8");
    base.addColorStop(0.68, "#a78bfa");
    base.addColorStop(0.82, "#fde047");
    base.addColorStop(0.94, "#5eead4");
    base.addColorStop(1.0, "#bae6fd");
    ctx.fillStyle = base;
    ctx.fillRect(0, 0, size, size);

    ctx.save();
    ctx.translate(size / 2, size / 2);
    ctx.rotate(-0.55);
    const beam1 = ctx.createLinearGradient(-160, 0, 160, 0);
    beam1.addColorStop(0, "rgba(255,255,255,0)");
    beam1.addColorStop(0.3, "rgba(255,255,255,0.68)");
    beam1.addColorStop(0.5, "rgba(244,114,208,0.62)");
    beam1.addColorStop(0.7, "rgba(56,189,248,0.66)");
    beam1.addColorStop(1, "rgba(255,255,255,0)");
    ctx.fillStyle = beam1;
    ctx.fillRect(-180, -34, 360, 68);
    ctx.restore();

    const color = new THREE.CanvasTexture(canvas);
    color.colorSpace = THREE.SRGBColorSpace;
    color.wrapS = color.wrapT = THREE.RepeatWrapping;
    color.needsUpdate = true;

    const emissive = new THREE.CanvasTexture(canvas);
    emissive.colorSpace = THREE.SRGBColorSpace;
    emissive.wrapS = emissive.wrapT = THREE.RepeatWrapping;
    emissive.needsUpdate = true;

    return { color, emissive };
}

function createNeonTextures(): { color: THREE.CanvasTexture; emissive: THREE.CanvasTexture } {
    const size = 256;
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d")!;

    const grad = ctx.createLinearGradient(0, 0, size, size);
    grad.addColorStop(0, "#22d3ee");
    grad.addColorStop(0.45, "#a855f7");
    grad.addColorStop(1, "#f43f5e");
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, size, size);

    const color = new THREE.CanvasTexture(canvas);
    color.colorSpace = THREE.SRGBColorSpace;
    color.needsUpdate = true;
    const emissive = new THREE.CanvasTexture(canvas);
    emissive.colorSpace = THREE.SRGBColorSpace;
    emissive.needsUpdate = true;
    return { color, emissive };
}

function buildKvEnvironmentCanvas(img: HTMLImageElement): HTMLCanvasElement {
    const canvas = document.createElement("canvas");
    canvas.width = 512;
    canvas.height = 256;
    const ctx = canvas.getContext("2d")!;
    ctx.fillStyle = "#2b2f3a";
    ctx.fillRect(0, 0, 512, 256);
    ctx.filter = "blur(5px) saturate(1.28) brightness(1.18)";
    ctx.drawImage(img, 0, 0, 256, 256);
    ctx.save();
    ctx.translate(512, 0);
    ctx.scale(-1, 1);
    ctx.drawImage(img, 0, 0, 256, 256);
    ctx.restore();
    ctx.filter = "none";
    const sheen = ctx.createRadialGradient(256, 36, 12, 256, 36, 150);
    sheen.addColorStop(0, "rgba(255,255,255,0.65)");
    sheen.addColorStop(1, "rgba(255,255,255,0)");
    ctx.fillStyle = sheen;
    ctx.fillRect(80, 0, 352, 150);
    return canvas;
}

function buildBumpFromImage(img: HTMLImageElement): THREE.CanvasTexture {
    const canvas = document.createElement("canvas");
    canvas.width = 256;
    canvas.height = 256;
    const ctx = canvas.getContext("2d")!;
    ctx.drawImage(img, 0, 0, 256, 256);
    const data = ctx.getImageData(0, 0, 256, 256);
    const px = data.data;
    for (let i = 0; i < px.length; i += 4) {
        const lum = Math.round(px[i] * 0.299 + px[i + 1] * 0.587 + px[i + 2] * 0.114);
        px[i] = lum;
        px[i + 1] = lum;
        px[i + 2] = lum;
    }
    ctx.putImageData(data, 0, 0);
    const tex = new THREE.CanvasTexture(canvas);
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.needsUpdate = true;
    return tex;
}

function createSoftShadowTexture(): THREE.CanvasTexture {
    const canvas = document.createElement("canvas");
    canvas.width = 256;
    canvas.height = 256;
    const ctx = canvas.getContext("2d")!;
    const grad = ctx.createRadialGradient(128, 128, 12, 128, 128, 118);
    grad.addColorStop(0, "rgba(255,255,255,0.85)");
    grad.addColorStop(0.55, "rgba(255,255,255,0.32)");
    grad.addColorStop(1, "rgba(255,255,255,0)");
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 256, 256);
    const tex = new THREE.CanvasTexture(canvas);
    tex.needsUpdate = true;
    return tex;
}

function createProceduralPattern(pattern: AiMaterialPattern): { bump: THREE.CanvasTexture; color?: THREE.CanvasTexture } {
    const size = 256;
    const bumpCanvas = document.createElement("canvas");
    bumpCanvas.width = size;
    bumpCanvas.height = size;
    const ctx = bumpCanvas.getContext("2d")!;
    ctx.fillStyle = "#808080";
    ctx.fillRect(0, 0, size, size);

    let colorTex: THREE.CanvasTexture | undefined;

    if (pattern === "brushed") {
        for (let y = 0; y < size; y += 1) {
            const v = 104 + ((y * 37) % 48);
            ctx.fillStyle = `rgb(${v},${v},${v})`;
            ctx.fillRect(0, y, size, 1);
        }
    } else if (pattern === "carbon") {
        const colCanvas = document.createElement("canvas");
        colCanvas.width = size;
        colCanvas.height = size;
        const cctx = colCanvas.getContext("2d")!;
        const step = 16;
        for (let y = 0; y < size; y += step) {
            for (let x = 0; x < size; x += step) {
                const diag = ((x + y) / step) % 2 === 0;
                ctx.fillStyle = diag ? "#b8b8b8" : "#4a4a4a";
                ctx.fillRect(x, y, step, step);
                cctx.fillStyle = diag ? "#383e4a" : "#1c1f26";
                cctx.fillRect(x, y, step, step);
                cctx.fillStyle = diag ? "rgba(255,255,255,0.12)" : "rgba(0,0,0,0.2)";
                cctx.fillRect(x, y, step, step / 2);
            }
        }
        colorTex = new THREE.CanvasTexture(colCanvas);
        colorTex.colorSpace = THREE.SRGBColorSpace;
        colorTex.wrapS = colorTex.wrapT = THREE.RepeatWrapping;
        colorTex.repeat.set(4, 4);
    } else if (pattern === "wood") {
        const colCanvas = document.createElement("canvas");
        colCanvas.width = size;
        colCanvas.height = size;
        const cctx = colCanvas.getContext("2d")!;
        for (let y = 0; y < size; y += 1) {
            const wave = Math.sin(y * 0.14) * 14 + Math.sin(y * 0.04) * 22;
            const lum = Math.max(40, Math.min(220, Math.round(128 + wave)));
            ctx.fillStyle = `rgb(${lum},${lum},${lum})`;
            ctx.fillRect(0, y, size, 1);
            const r = Math.round(118 + wave * 0.75);
            const g = Math.round(76 + wave * 0.5);
            const b = Math.round(48 + wave * 0.32);
            cctx.fillStyle = `rgb(${r},${g},${b})`;
            cctx.fillRect(0, y, size, 1);
        }
        colorTex = new THREE.CanvasTexture(colCanvas);
        colorTex.colorSpace = THREE.SRGBColorSpace;
        colorTex.wrapS = colorTex.wrapT = THREE.RepeatWrapping;
        colorTex.repeat.set(2, 2);
    } else if (pattern === "marble") {
        const colCanvas = document.createElement("canvas");
        colCanvas.width = size;
        colCanvas.height = size;
        const cctx = colCanvas.getContext("2d")!;
        cctx.fillStyle = "#f7f5f0";
        cctx.fillRect(0, 0, size, size);
        for (let i = 0; i < 18; i += 1) {
            ctx.strokeStyle = i % 3 === 0 ? "rgba(60,60,60,0.34)" : "rgba(210,210,210,0.24)";
            ctx.lineWidth = 1.2 + (i % 3);
            cctx.strokeStyle = i % 4 === 0 ? "rgba(196,164,102,0.32)" : "rgba(104,100,94,0.24)";
            cctx.lineWidth = 1.4 + (i % 2);
            ctx.beginPath();
            cctx.beginPath();
            const startY = (i * 19) % size;
            ctx.moveTo(0, startY);
            cctx.moveTo(0, startY);
            for (let x = 0; x <= size; x += 16) {
                const y = startY + Math.sin(x * 0.045 + i) * 18 + Math.cos(x * 0.09 - i) * 8;
                ctx.lineTo(x, y);
                cctx.lineTo(x, y);
            }
            ctx.stroke();
            cctx.stroke();
        }
        colorTex = new THREE.CanvasTexture(colCanvas);
        colorTex.colorSpace = THREE.SRGBColorSpace;
        colorTex.wrapS = colorTex.wrapT = THREE.RepeatWrapping;
    } else if (pattern === "leather") {
        for (let i = 0; i < 900; i += 1) {
            const x = (i * 73) % size;
            const y = (i * 137) % size;
            const r = 3 + (i % 4);
            ctx.fillStyle = i % 2 === 0 ? "rgba(202,202,202,0.45)" : "rgba(74,74,74,0.45)";
            ctx.beginPath();
            ctx.arc(x, y, r, 0, Math.PI * 2);
            ctx.fill();
        }
    } else if (pattern === "knit") {
        ctx.strokeStyle = "#d8d8d8";
        ctx.lineWidth = 3;
        for (let y = 0; y < size; y += 16) {
            for (let x = 0; x < size; x += 16) {
                ctx.beginPath();
                ctx.moveTo(x + 2, y + 3);
                ctx.lineTo(x + 8, y + 13);
                ctx.lineTo(x + 14, y + 3);
                ctx.stroke();
            }
        }
    } else if (pattern === "crystal") {
        for (let i = 0; i < 64; i += 1) {
            const x = (i * 53) % size;
            const y = (i * 97) % size;
            const r = 10 + (i % 24);
            ctx.fillStyle = i % 2 === 0 ? "rgba(240,240,240,0.3)" : "rgba(55,55,55,0.22)";
            ctx.beginPath();
            ctx.moveTo(x, y - r);
            ctx.lineTo(x + r * 0.85, y + r * 0.5);
            ctx.lineTo(x - r * 0.85, y + r * 0.5);
            ctx.closePath();
            ctx.fill();
        }
    } else if (pattern === "fabric") {
        for (let i = 0; i < size; i += 4) {
            ctx.fillStyle = i % 8 === 0 ? "rgba(216,216,216,0.26)" : "rgba(72,72,72,0.2)";
            ctx.fillRect(0, i, size, 2);
            ctx.fillRect(i, 0, 2, size);
        }
    } else {
        for (let i = 0; i < 2400; i += 1) {
            const x = (i * 61) % size;
            const y = (i * 113) % size;
            const v = 50 + ((i * 29) % 156);
            ctx.fillStyle = `rgba(${v},${v},${v},0.42)`;
            ctx.fillRect(x, y, 2 + (i % 3), 2 + (i % 3));
        }
    }

    const bump = new THREE.CanvasTexture(bumpCanvas);
    bump.wrapS = bump.wrapT = THREE.RepeatWrapping;
    bump.repeat.set(pattern === "knit" || pattern === "leather" ? 3 : 2, pattern === "knit" || pattern === "leather" ? 3 : 2);
    bump.needsUpdate = true;
    return { bump, color: colorTex };
}
