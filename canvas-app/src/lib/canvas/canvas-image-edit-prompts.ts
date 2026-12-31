// AI 图像编辑三件套的提示词构造器（AI 转面 / AI 打光 / 全景图）。
// 全部是纯函数、零 i18n / 零 React 依赖，可在 node 下直测。
// 提示词面向生图模型，刻意保持英文 —— 上游模型（gpt-image 系 / Qwen-Image）对英文空间指令的
// 跟随明显好于中文；用户可见的文案（节点标题、按钮）由调用方用 i18n 另行生成。
//
// 坐标系约定（三条链路共用，照 Toonflow 验证过的模板）：
// 以参考图为坐标基 —— +X 指向参考图右缘、+Y 向上、+Z 指向原相机；
// 主体在原点，原相机在 (0, 0, 4.8)，新相机/光源按方位角换算坐标写进提示词。
// ⚠️ 方向号：本文件的 azimuth 遵循「+X = 参考图右缘」的物理约定（正 = 相机/光源在参考图右侧）。
// 画布 UI 的「向右旋转 N 度」是「看到主体右侧」= 相机移到参考图**左**缘，调用方传参前必须取负号
// （见 buildAiAnglePrompt 内的换算注释），别把两套正负号混掉。

export type AiAngleParams = {
    /** 画布 UI 的水平角：>0 = 向右旋转（看到主体右侧）。内部换算成相机方位角。 */
    horizontalAngle: number;
    /** 画布 UI 的俯仰角：>0 = 俯视（相机在上方往下看）。 */
    pitchAngle: number;
    /** 相机距离（归一化单位，参考机位 4.8）。 */
    cameraDistance: number;
    /** 广角（24mm 等效）；false = 标准 50mm。 */
    wideAngle: boolean;
};

export type AiLightingParams = {
    /** 主光方位角（度，-180~180）：+X = 参考图右缘。 */
    azimuth: number;
    /** 主光仰角（度，-90~90）：>0 = 光源在上方。 */
    elevation: number;
    /** 主光强度（0~100）。 */
    brightness: number;
    /** 主光色（#rrggbb，空串 = 不指定）。 */
    lightColor: string;
    /** 是否启用独立轮廓光。 */
    rimLight: boolean;
    rimAzimuth: number;
    rimElevation: number;
    rimBrightness: number;
    rimColor: string;
    /** 预设 id（取自 lightingPresets），仅用于拼预设描述句。 */
    preset?: string;
};

export type AiPanoramaMode = "sphere" | "cylinder";

export type AiMaterialScope = "subject" | "mask";
export type AiMaterialTarget = "auto" | "typography" | "object";
export type AiMaterialDepth = "flat" | "emboss" | "extrude" | "inflate";
export type AiMaterialBackground = "keep" | "transparent" | "studioDark" | "studioLight";
export type AiMaterialRefMode = "material" | "kv";
export type AiMaterialCategory = "metal" | "translucent" | "craft" | "soft";
export type AiMaterialPattern = "none" | "brushed" | "crystal" | "marble" | "stone" | "wood" | "leather" | "fabric" | "knit" | "carbon";

export type AiMaterialParams = {
    /** 预设材质 id（空串表示仅用参考图直换或自定义描述） */
    preset: string;
    /** 作用范围：subject=主体/字形整体替换；mask=局部涂抹替换 */
    scope: AiMaterialScope;
    /** 替换对象类型：auto=智能识别 / typography=立体字体 / object=物品主体 */
    target: AiMaterialTarget;
    /** 立体形态：flat=平贴原形 / emboss=精致浮雕 / extrude=厚重3D / inflate=充气膨胀 */
    depth: AiMaterialDepth;
    /** 表面光泽度（0=极哑光磨砂 ~ 100=镜面高光；undefined 表示沿用预设默认光泽） */
    gloss?: number;
    /** 金属质感强度（0=非金属 ~ 100=纯金属反射；undefined 表示沿用预设默认） */
    metalness?: number;
    /** 可选材质染色色值（#rrggbb，空串表示保持材质原生本色） */
    tint?: string;
    /** 可选叠加工艺特效芯片 id 列表（如金边倒角、凝露水珠、做旧磨损等） */
    effects?: string[];
    /** 输出背景（仅 scope==="subject" 生效）：transparent / keep / studioDark / studioLight */
    background: AiMaterialBackground;
    /** 额外参考图模式：material=提取材质直换 / kv=贴合KV海报色调与环境反射 */
    refMode: AiMaterialRefMode;
    /** 是否附带了额外参考图（构造器据此引用 Image 2） */
    hasReferenceImage?: boolean;
    /** 可选补充细节描述 */
    customPrompt?: string;
};

/** 相机距离的景别换算（与 Toonflow 同一阈值，仅用于节点标题等展示层）。 */
export function aiAngleShotLabel(distance: number): "close" | "medium" | "far" {
    return distance <= 3.5 ? "close" : distance >= 7 ? "far" : "medium";
}

/** 方位角 + 仰角 → 归一化相机/光源坐标（原相机在 (0,0,4.8)，主体在原点）。 */
export function aiOrbitPosition(azimuth: number, elevation: number, distance = 4.8) {
    const az = (azimuth * Math.PI) / 180;
    const el = (elevation * Math.PI) / 180;
    return {
        x: Number((distance * Math.cos(el) * Math.sin(az)).toFixed(3)),
        y: Number((distance * Math.sin(el)).toFixed(3)),
        z: Number((distance * Math.cos(el) * Math.cos(az)).toFixed(3)),
    };
}

function clamp(value: number, min: number, max: number, fallback: number) {
    return Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : fallback;
}

function wrapAzimuth(value: number, fallback = 0) {
    if (!Number.isFinite(value)) return fallback;
    return ((((value + 180) % 360) + 360) % 360) - 180;
}

// ─── AI 转面 ───────────────────────────────────────────────────────────────

/** 方位预设：值是「画布 UI 语义」（horizontalAngle > 0 = 向右旋转）。 */
export const aiAnglePresets = [
    { id: "front", label: { zh: "正面", en: "Front" }, params: { horizontalAngle: 0, pitchAngle: 0 } },
    { id: "rightFront", label: { zh: "右前 45°", en: "Right front 45°" }, params: { horizontalAngle: 45, pitchAngle: 0 } },
    { id: "right", label: { zh: "右侧 90°", en: "Right side 90°" }, params: { horizontalAngle: 90, pitchAngle: 0 } },
    { id: "rightBack", label: { zh: "右后 135°", en: "Right rear 135°" }, params: { horizontalAngle: 135, pitchAngle: 0 } },
    { id: "back", label: { zh: "背面 180°", en: "Back 180°" }, params: { horizontalAngle: 180, pitchAngle: 0 } },
    { id: "leftBack", label: { zh: "左后 135°", en: "Left rear 135°" }, params: { horizontalAngle: -135, pitchAngle: 0 } },
    { id: "left", label: { zh: "左侧 90°", en: "Left side 90°" }, params: { horizontalAngle: -90, pitchAngle: 0 } },
    { id: "leftFront", label: { zh: "左前 45°", en: "Left front 45°" }, params: { horizontalAngle: -45, pitchAngle: 0 } },
    { id: "high", label: { zh: "俯拍", en: "High angle" }, params: { horizontalAngle: 0, pitchAngle: 60 } },
    { id: "low", label: { zh: "仰拍", en: "Low angle" }, params: { horizontalAngle: 0, pitchAngle: -60 } },
] as const;

const ANGLE_FOCAL_LENGTHS = { standard: 50, wide: 24 } as const;

/**
 * 把画布 UI 参数换算成物理相机参数。
 * 「向右旋转 N 度」= 看到主体右侧 = 相机移到参考图左缘 = 物理 azimuth 取负。
 * 俯仰角同向（俯视 = 相机在上方 = elevation 正）。
 */
export function toAiAnglePhysical(params: AiAngleParams) {
    return {
        azimuth: wrapAzimuth(-params.horizontalAngle),
        elevation: clamp(params.pitchAngle, -80, 80, 0),
        distance: clamp(params.cameraDistance, 2, 10, 4.8),
        lens: (params.wideAngle ? "wide" : "standard") as keyof typeof ANGLE_FOCAL_LENGTHS,
    };
}

/** AI 转面提示词（移植自 Toonflow imageMultiAngle.ts，{{ref 1}} 换成「the reference image」）。 */
export function buildAiAnglePrompt(params: AiAngleParams) {
    const { azimuth, elevation, distance, lens } = toAiAnglePhysical(params);
    const position = aiOrbitPosition(azimuth, elevation, distance);
    const cameraSide = azimuth < 0 ? "LEFT" : "RIGHT";
    const aimSide = azimuth < 0 ? "RIGHT" : "LEFT";
    const rearView = Math.abs(azimuth) > 90;
    const horizontal =
        azimuth === 0
            ? "Keep the camera on the original horizontal viewing axis."
            : azimuth === -180
              ? "REVERSE VIEW: move the camera 180 degrees around the subject to the exact opposite side of the original camera. Show the surfaces facing away from the reference camera."
              : rearView
                ? `REAR VIEW relative to the reference camera: orbit ${Math.abs(azimuth)} degrees toward reference-image ${cameraSide}, continuing PAST the side view into the rear hemisphere. The camera is ${180 - Math.abs(azimuth)} degrees short of the exact opposite viewpoint, on its ${cameraSide} side, looking back toward the subject center. Reveal the surfaces hidden from the reference camera instead of repeating its front or side view.`
                : `Move the CAMERA ${Math.abs(azimuth)} degrees around the subject toward the ${cameraSide} edge of the reference image. The camera is physically on the reference-image ${cameraSide} side, with its lens aimed ${aimSide} toward the subject center. These are camera positions, not instructions to turn the subject or move it within the frame.`;
    const vertical =
        elevation === 0
            ? "Keep the original vertical camera angle."
            : `Place the camera ${Math.abs(elevation)} degrees ${elevation > 0 ? "above the original viewing plane, with the lens aimed DOWN" : "below the original viewing plane, with the lens aimed UP"} toward the subject center.`;
    const lensText = lens === "wide" ? "wide-angle lens without fisheye distortion" : "standard lens";
    const visibility = rearView
        ? "Reconstruct the previously unseen surfaces consistently with the reference. Identity consistency does not require the original face to remain visible: allow the head, body and objects to occlude features naturally. When the reference shows a person from the front, a near-180-degree view shows the back of the head, hair, shoulders and clothing; do not turn the head toward the new camera or copy facial features and front clothing details onto the back. If the reference already shows the person's back, the reverse view may reveal their front."
        : "Render the requested viewpoint with corresponding changes to visible surfaces, occlusion and background perspective.";
    return [
        `Photograph the scene in the reference image from a NEW CAMERA POSITION. ${horizontal} ${vertical} Move only the camera; keep the subject and scene in their original world orientation.`,
        `Use the reference image as the coordinate basis: +X points to its right edge, +Y points up, +Z points toward the original camera. The subject center is (0, 0, 0), the original camera is (0, 0, 4.8), and the new camera is (${position.x}, ${position.y}, ${position.z}), looking at (0, 0, 0).`,
        `Camera distance: ${distance.toFixed(1)} normalized units, where the reference distance is 4.8; use ${(distance / 4.8).toFixed(2)} times the reference camera-to-subject distance. Use a ${ANGLE_FOCAL_LENGTHS[lens]}mm equivalent ${lensText}.`,
        `Preserve the same subjects, identities, number, clothing, hairstyles, colors, materials and visual style. ${visibility} Update the background perspective for the new camera position. Do not mirror the image, swap anatomical left and right, or use a flat perspective warp instead of a new viewpoint. Output one finished image without added cameras, guides or text labels.`,
    ].join("\n");
}

// ─── AI 打光 ───────────────────────────────────────────────────────────────

export const lightingPresets = [
    { id: "film", label: { zh: "柔曝胶片", en: "Airy film" }, prompt: "airy high-key exposure with gently faded highlights, broad soft illumination and a subtle analogue-film finish", settings: { azimuth: 0, elevation: 25, brightness: 85, lightColor: "#fff3dd", rimLight: false } },
    { id: "blue", label: { zh: "冰蓝背光", en: "Ice-blue backlight" }, prompt: "a cool blue backlight separating the silhouette from the scene, restrained frontal fill and a luminous atmospheric edge", settings: { azimuth: 0, elevation: 20, brightness: 25, lightColor: "#ffffff", rimLight: true, rimAzimuth: -180, rimElevation: 20, rimBrightness: 70, rimColor: "#72a7ff" } },
    { id: "portrait", label: { zh: "经典肖像", en: "Classic portrait" }, prompt: "a sculpted portrait key light from the upper side, a small triangular highlight on the shadowed cheek and rich painterly tonal depth", settings: { azimuth: -45, elevation: 35, brightness: 50, lightColor: "#ffffff", rimLight: false } },
    { id: "neon", label: { zh: "霓虹夜色", en: "Neon night" }, prompt: "contrasting cyan and pink light spilling across existing surfaces, vivid nocturnal color separation and a futuristic urban mood", settings: { azimuth: 90, elevation: 10, brightness: 55, lightColor: "#52e5ec", rimLight: true, rimAzimuth: -135, rimElevation: 15, rimBrightness: 65, rimColor: "#ff67ca" } },
    { id: "sunset", label: { zh: "暮色暖调", en: "Dusk warmth" }, prompt: "low amber sunset illumination, elongated soft shadows and warm nostalgic color with a dreamy dusk atmosphere", settings: { azimuth: -120, elevation: 10, brightness: 65, lightColor: "#ffad69", rimLight: true, rimAzimuth: 150, rimElevation: 10, rimBrightness: 50, rimColor: "#ffc078" } },
    { id: "noir", label: { zh: "暗影悬疑", en: "Shadow noir" }, prompt: "restrained low-key illumination, dense shadow areas and selective highlights for a tense monochromatic cinematic mood", settings: { azimuth: -90, elevation: 30, brightness: 15, lightColor: "#ffffff", rimLight: false } },
    { id: "golden", label: { zh: "金色柔光", en: "Golden glow" }, prompt: "gentle late-afternoon golden light, smooth luminous skin highlights and delicate warm reflections with natural shadow detail", settings: { azimuth: -45, elevation: 15, brightness: 65, lightColor: "#ffd28a", rimLight: false } },
    { id: "steel", label: { zh: "冷灰银幕", en: "Steel screen" }, prompt: "muted steel-blue and slate-grey cinematic lighting, controlled saturation, crisp tonal separation and subtle cool shadows", settings: { azimuth: 45, elevation: 25, brightness: 40, lightColor: "#b7c9db", rimLight: false } },
] as const;

export function normalizeLightingParams(value: Partial<AiLightingParams>): AiLightingParams {
    const source = value && typeof value === "object" ? value : {};
    return {
        azimuth: wrapAzimuth(Number(source.azimuth)),
        elevation: clamp(Number(source.elevation), -90, 90, 0),
        brightness: clamp(Number(source.brightness), 0, 100, 50),
        lightColor: /^#[\da-f]{6}$/i.test(String(source.lightColor || "")) ? String(source.lightColor) : "#ffffff",
        rimLight: source.rimLight === true,
        rimAzimuth: wrapAzimuth(Number(source.rimAzimuth), -180),
        rimElevation: clamp(Number(source.rimElevation), -90, 90, 20),
        rimBrightness: clamp(Number(source.rimBrightness), 0, 100, 50),
        rimColor: /^#[\da-f]{6}$/i.test(String(source.rimColor || "")) ? String(source.rimColor) : "#ffffff",
        preset: typeof source.preset === "string" && lightingPresets.some((item) => item.id === source.preset) ? source.preset : "",
    };
}

function lightingDirectionPrompt(azimuth: number, elevation: number, source: "key" | "rim") {
    const position = aiOrbitPosition(azimuth, elevation, 1);
    const side = azimuth < 0 ? "LEFT" : "RIGHT";
    const rear = Math.abs(azimuth) > 90;
    const horizontal =
        azimuth === 0
            ? "on the reference-camera side of the subject"
            : azimuth === -180
              ? "behind the subject, opposite the reference camera"
              : Math.abs(azimuth) === 90
                ? `directly to reference-image ${side} of the subject`
                : `${rear ? "behind the subject" : "on the reference-camera side"}, toward reference-image ${side}`;
    const vertical =
        elevation === 0
            ? "at subject-center height"
            : `${Math.abs(elevation)} degrees ${elevation > 0 ? "above" : "below"} the horizontal plane through the subject center`;
    const placement = Math.abs(elevation) === 90 ? `directly ${elevation > 0 ? "above" : "below"} the subject center` : `${horizontal}, ${vertical}`;
    const effect =
        rear && Math.abs(elevation) < 90
            ? "This is backlighting: illuminate surfaces facing this rear source and visible silhouette edges, not frontal fill from the camera side."
            : "Illuminate surfaces facing this source; shadows fall away from the source according to the scene geometry.";
    return `Place the unseen ${source} light source ${placement}, at azimuth ${azimuth} degrees and elevation ${elevation} degrees. Its normalized source position is (${position.x}, ${position.y}, ${position.z}), where +X is reference-image RIGHT, +Y is UP and +Z points toward the original camera. Light travels FROM this position TOWARD the subject center, not in the named source-side direction. ${effect}`;
}

const BRIGHTNESS_STEPS = [
    "very subdued exposure with deep shadows and only faint highlights",
    "restrained brightness with soft highlights and readable dark tones",
    "balanced exposure with natural midtones and preserved highlight detail",
    "bright illumination with open shadows and luminous midtones",
    "intense high-key exposure with radiant highlights and a light overall tone",
];

/** AI 打光提示词（移植自 Toonflow imageLighting.ts）。 */
export function buildAiLightingPrompt(value: Partial<AiLightingParams>) {
    const settings = normalizeLightingParams(value);
    const consistency = [
        "Relight the reference image while keeping its original scene, composition, viewpoint and background geometry intact",
        "Retain every person's identity, facial features, hairstyle, clothing, pose and ongoing action",
        "Keep the original subject count, placement and relationships; do not introduce or remove people or objects",
        "Treat all lighting descriptions as illumination effects only; never depict lamps, spotlights, softboxes, reflectors, candles, torches or any lighting equipment",
        "Limit edits to illumination direction, intensity, color, shadow, contrast and atmosphere",
    ].join(". ");
    const presetPrompt = lightingPresets.find((item) => item.id === settings.preset)?.prompt ?? "";
    const keyLight = lightingDirectionPrompt(settings.azimuth, settings.elevation, "key");
    const brightness = BRIGHTNESS_STEPS[Math.min(4, Math.floor(settings.brightness / 20))];
    const rim = settings.rimLight
        ? `use an independent source for rim and edge highlights where its specified position permits; do not move this source to the opposite side to create a rim; ${lightingDirectionPrompt(settings.rimAzimuth, settings.rimElevation, "rim")}; rim intensity ${Math.round(settings.rimBrightness)}%${settings.rimColor ? `, tinted toward ${settings.rimColor}` : ""}`
        : "";
    const tint = settings.lightColor ? `tint the key illumination toward ${settings.lightColor}, keeping the subject's original surface colors recognizable` : "";
    const meta = `[relight key azimuth:${Math.round(settings.azimuth)}deg elevation:${Math.round(settings.elevation)}deg intensity:${Math.round(settings.brightness)}% rim:${settings.rimLight ? `on azimuth:${Math.round(settings.rimAzimuth)}deg elevation:${Math.round(settings.rimElevation)}deg intensity:${Math.round(settings.rimBrightness)}% color:${settings.rimColor || "neutral"}` : "off"}]`;
    return [consistency, presetPrompt, keyLight, brightness, rim, tint, meta].filter(Boolean).join(", ");
}

// ─── 全景图 ────────────────────────────────────────────────────────────────

/** 全景图提示词（移植自 Toonflow imagePanorama.ts）。 */
export function buildAiPanoramaPrompt(mode: AiPanoramaMode) {
    return [
        "Use the reference image to reconstruct and extend the same environment around a single stationary camera position. Preserve the scene identity, subjects, materials, colors, lighting and visual style. Infer unseen surroundings consistently.",
        mode === "sphere"
            ? "Output a 720-degree full spherical panorama as one equirectangular image with a strict 2:1 aspect ratio, covering 360 degrees of longitude and 180 degrees of latitude. Include the complete zenith and nadir, with the horizon vertically centered. The left and right edges must join seamlessly. This must be a flat equirectangular texture ready to map onto the inside of a sphere."
            : "Output a 360-degree horizontal cylindrical panorama as one image with a strict 4:1 aspect ratio. Cover a complete horizontal revolution around the camera, keep the horizon level and vertically centered, and make the left and right edges join seamlessly. This must be a flat cylindrical texture ready to map onto the inside of a cylinder.",
        "Produce one continuous panorama without panels, grids, borders, seams, labels, text, watermarks, cameras or interface controls. Do not output a little-planet view, fisheye view or a picture of a panorama viewer.",
    ].join("\n");
}

// ─── 材质替换（商业 KV 3D 立体字 & 物品实体 PBR 物理材质重塑）────────────────────

export type MaterialPbrSpec = {
    color: string;
    metalness: number;
    roughness: number;
    clearcoat?: number;
    clearcoatRoughness?: number;
    transmission?: number;
    ior?: number;
    thickness?: number;
    iridescence?: number;
    emissive?: string;
    emissiveIntensity?: number;
    sheen?: number;
    sheenColor?: string;
    pattern?: AiMaterialPattern;
    bumpScale?: number;
    /** 默认光泽度（0~100，用于 UI 滑条回显） */
    defaultGloss: number;
};

export type MaterialPresetItem = {
    id: string;
    category: AiMaterialCategory;
    label: { zh: string; en: string };
    prompt: string;
    /** 实时 WebGL PBR 物理材质参数 */
    pbr: MaterialPbrSpec;
    /** CSS 缩略材质球渲染参数（高频切换与 WebGL 降级兜底） */
    swatch: {
        base: string;
        highlight: string;
        rim: string;
        glow?: string;
    };
};

export const materialCategories: readonly { key: AiMaterialCategory; label: { zh: string; en: string } }[] = [
    { key: "metal", label: { zh: "金属", en: "Metal" } },
    { key: "translucent", label: { zh: "透光", en: "Glass" } },
    { key: "craft", label: { zh: "器物", en: "Craft" } },
    { key: "soft", label: { zh: "柔塑", en: "Soft" } },
] as const;

export type MaterialEffectItem = {
    id: string;
    label: { zh: string; en: string };
    prompt: string;
};

/** 商业 KV 常用工艺细节一键叠加标签（可多选，降低自定义描述门槛） */
export const materialSurfaceEffects: readonly MaterialEffectItem[] = [
    { id: "goldTrim", label: { zh: "金边倒角", en: "Gold bevel" }, prompt: "delicate polished 24K gold metallic trim along chamfered bevel edges" },
    { id: "droplets", label: { zh: "凝露水珠", en: "Water drops" }, prompt: "crisp realistic micro condensation water droplets beading naturally on the surface" },
    { id: "wear", label: { zh: "微旧质感", en: "Subtle wear" }, prompt: "authentic subtle brushed micro-scratches and fine aged patina along raised edges" },
    { id: "rimGlow", label: { zh: "边缘流光", en: "Rim glow" }, prompt: "crisp luminous neon rim-light energy tracing the sculptural contours" },
    { id: "frost", label: { zh: "细腻雾霜", en: "Fine frost" }, prompt: "delicate micro-frosted satin dust finish softening specular reflections" },
    { id: "bubbles", label: { zh: "内部气泡", en: "Inner bubbles" }, prompt: "tiny suspended artistic micro-bubbles and optical light caustics trapped inside the volume" },
] as const;

export const materialPresets: readonly MaterialPresetItem[] = [
    // ── 金属（6）──
    {
        id: "chrome",
        category: "metal",
        label: { zh: "液态铬银", en: "Liquid chrome" },
        prompt: "mirror-polished liquid chrome silver metal with crisp studio environment reflections, fluid mercury-like specular bevel highlights, high reflectivity and razor-sharp metallic edges",
        pbr: { color: "#e8edf5", metalness: 1.0, roughness: 0.05, clearcoat: 0.65, clearcoatRoughness: 0.04, pattern: "none", defaultGloss: 95 },
        swatch: {
            base: "radial-gradient(circle at 32% 28%, #ffffff 0%, #e4e7ec 22%, #8e96a3 52%, #232730 82%, #c9d2df 100%)",
            highlight: "rgba(255,255,255,0.94)",
            rim: "rgba(218,228,242,0.75)",
        },
    },
    {
        id: "gold",
        category: "metal",
        label: { zh: "拉丝鎏金", en: "Brushed gold" },
        prompt: "luxurious 24K brushed champagne gold metal with fine anisotropic satin metallic grain, chamfered mirror-polished golden bevels, warm specular highlights and prestige commercial luster",
        pbr: { color: "#e7bf62", metalness: 0.96, roughness: 0.22, clearcoat: 0.35, pattern: "brushed", bumpScale: 0.018, defaultGloss: 78 },
        swatch: {
            base: "radial-gradient(circle at 30% 26%, #fff7d6 0%, #f3cf7a 28%, #b88428 60%, #4b310a 88%, #e2b454 100%)",
            highlight: "rgba(255,244,200,0.9)",
            rim: "rgba(246,204,114,0.72)",
        },
    },
    {
        id: "rosegold",
        category: "metal",
        label: { zh: "玫瑰香槟", en: "Rose gold" },
        prompt: "refined polished rose champagne gold alloy with warm blush-copper metallic reflections, silky fine micro-satin sheen and luxury jewelry-grade chamfered specular edges",
        pbr: { color: "#e4a696", metalness: 0.94, roughness: 0.14, clearcoat: 0.45, pattern: "brushed", bumpScale: 0.01, defaultGloss: 86 },
        swatch: {
            base: "radial-gradient(circle at 30% 26%, #fff1eb 0%, #f2b7a6 28%, #b86c5c 62%, #4a231c 88%, #e8ab9a 100%)",
            highlight: "rgba(255,236,228,0.9)",
            rim: "rgba(244,186,168,0.72)",
        },
    },
    {
        id: "obsidian",
        category: "metal",
        label: { zh: "黑金曜石", en: "Black titanium" },
        prompt: "stealth anodized black titanium and polished obsidian with deep dark metallic sheen, crisp champagne-silver rim highlights on chamfered edges and high-contrast luxury industrial finish",
        pbr: { color: "#23252c", metalness: 0.88, roughness: 0.2, clearcoat: 0.85, clearcoatRoughness: 0.12, pattern: "none", defaultGloss: 80 },
        swatch: {
            base: "radial-gradient(circle at 30% 26%, #7d818c 0%, #31343c 30%, #14151a 68%, #09090b 88%, #b99b63 100%)",
            highlight: "rgba(225,212,180,0.68)",
            rim: "rgba(196,166,110,0.58)",
        },
    },
    {
        id: "titanium",
        category: "metal",
        label: { zh: "阳极钛灰", en: "Anodized titanium" },
        prompt: "aerospace bead-blasted anodized titanium grey metal with fine micro-matte industrial grain, subtle cool gunmetal specular roll-off and precision CNC-machined bevel edges",
        pbr: { color: "#8c939e", metalness: 0.86, roughness: 0.36, clearcoat: 0.15, pattern: "brushed", bumpScale: 0.02, defaultGloss: 62 },
        swatch: {
            base: "radial-gradient(circle at 30% 26%, #dce2ea 0%, #969ea8 32%, #525862 68%, #22252b 92%, #aeb6c2 100%)",
            highlight: "rgba(232,238,246,0.78)",
            rim: "rgba(176,184,196,0.58)",
        },
    },
    {
        id: "bronze",
        category: "metal",
        label: { zh: "做旧古铜", en: "Aged bronze" },
        prompt: "sculptural patinated antique bronze metal with rich dark espresso undertones, burnished warm copper-gold highlights along raised edges and authentic museum-grade subtle verdigris patina",
        pbr: { color: "#8d6342", metalness: 0.82, roughness: 0.44, clearcoat: 0.12, pattern: "stone", bumpScale: 0.032, defaultGloss: 52 },
        swatch: {
            base: "radial-gradient(circle at 30% 26%, #e7be93 0%, #9b6b43 32%, #52351e 68%, #21150d 92%, #689485 100%)",
            highlight: "rgba(244,210,172,0.76)",
            rim: "rgba(130,178,162,0.55)",
        },
    },

    // ── 透光（6）──
    {
        id: "glass",
        category: "translucent",
        label: { zh: "晶透玻璃", en: "Crystal glass" },
        prompt: "ultra-clear optical crystal glass with physically accurate light refraction, subtle prismatic dispersion caustics, crisp glossy specular rims and clean translucent 3D depth",
        pbr: { color: "#dff3ff", metalness: 0.04, roughness: 0.04, transmission: 0.92, ior: 1.52, thickness: 1.4, clearcoat: 1.0, pattern: "none", defaultGloss: 96 },
        swatch: {
            base: "radial-gradient(circle at 30% 25%, rgba(255,255,255,0.96) 0%, rgba(214,238,255,0.6) 28%, rgba(128,176,214,0.34) 62%, rgba(36,52,74,0.54) 86%, rgba(210,242,255,0.88) 100%)",
            highlight: "rgba(255,255,255,0.96)",
            rim: "rgba(196,232,255,0.88)",
        },
    },
    {
        id: "acrylic",
        category: "translucent",
        label: { zh: "磨砂亚克力", en: "Frosted acrylic" },
        prompt: "translucent satin-frosted acrylic glass with smooth diffused milky light transmission, soft glowing frosted bevel edges, clean contemporary industrial design finish and tactile matte clarity",
        pbr: { color: "#eef4fb", metalness: 0.02, roughness: 0.36, transmission: 0.72, ior: 1.49, thickness: 1.1, clearcoat: 0.25, pattern: "none", defaultGloss: 56 },
        swatch: {
            base: "radial-gradient(circle at 32% 28%, rgba(255,255,255,0.95) 0%, rgba(218,228,242,0.76) 36%, rgba(148,164,186,0.56) 72%, rgba(72,82,98,0.68) 95%, rgba(235,242,252,0.9) 100%)",
            highlight: "rgba(255,255,255,0.86)",
            rim: "rgba(220,232,246,0.78)",
        },
    },
    {
        id: "ice",
        category: "translucent",
        label: { zh: "冰雕寒霜", en: "Frosted ice" },
        prompt: "sculpted translucent glacier ice with crisp frosted bevel edges, delicate internal crystalline micro-fractures, cool cyan-white subsurface scattering and refreshing icy sparkle",
        pbr: { color: "#bce8ff", metalness: 0.05, roughness: 0.24, transmission: 0.7, ior: 1.31, thickness: 1.5, clearcoat: 0.7, pattern: "crystal", bumpScale: 0.04, defaultGloss: 74 },
        swatch: {
            base: "radial-gradient(circle at 32% 28%, #f0fbff 0%, #bae6fd 32%, #60a5fa 66%, #1e3a5f 92%, #dcf4ff 100%)",
            highlight: "rgba(235,250,255,0.92)",
            rim: "rgba(186,230,253,0.8)",
        },
    },
    {
        id: "hologram",
        category: "translucent",
        label: { zh: "全息镭射", en: "Holographic foil" },
        prompt: "iridescent holographic dichroic prism finish shifting smoothly across pearlescent cyan, violet, silver and rose specular highlights with futuristic metallic foil sheen",
        pbr: { color: "#d8e6ff", metalness: 0.85, roughness: 0.12, iridescence: 1.0, clearcoat: 0.9, pattern: "none", defaultGloss: 90 },
        swatch: {
            base: "conic-gradient(from 210deg at 38% 36%, #e0f2fe, #c084fc, #f472b6, #67e8f9, #fef08a, #e0f2fe)",
            highlight: "rgba(255,255,255,0.88)",
            rim: "rgba(192,132,252,0.76)",
            glow: "rgba(168,85,247,0.3)",
        },
    },
    {
        id: "neon",
        category: "translucent",
        label: { zh: "赛博霓虹", en: "Cyber neon" },
        prompt: "luminous sculpted glass neon tubing with vibrant glowing electric cyan-magenta core, sleek dark metallic edge housing, controlled atmospheric bloom and futuristic cyberpunk energy",
        pbr: { color: "#19152a", metalness: 0.3, roughness: 0.1, clearcoat: 1.0, emissive: "#22d3ee", emissiveIntensity: 0.85, iridescence: 0.6, pattern: "none", defaultGloss: 92 },
        swatch: {
            base: "radial-gradient(circle at 32% 28%, #e0faff 0%, #22d3ee 28%, #3b0764 68%, #090714 90%, #f43f5e 100%)",
            highlight: "rgba(165,243,252,0.95)",
            rim: "rgba(244,63,94,0.82)",
            glow: "rgba(34,211,238,0.44)",
        },
    },
    {
        id: "amber",
        category: "translucent",
        label: { zh: "水波琥珀", en: "Honey amber" },
        prompt: "luminous translucent golden honey amber resin with warm internal glow, glossy glass-like surface polish, subtle organic fluid depth and rich cognac-gold subsurface refraction",
        pbr: { color: "#f59e0b", metalness: 0.05, roughness: 0.1, transmission: 0.76, ior: 1.54, thickness: 1.6, clearcoat: 0.95, pattern: "marble", bumpScale: 0.014, defaultGloss: 90 },
        swatch: {
            base: "radial-gradient(circle at 30% 25%, #fef3c7 0%, #f59e0b 34%, #b45309 70%, #451a03 94%, #fcd34d 100%)",
            highlight: "rgba(254,243,199,0.92)",
            rim: "rgba(251,191,36,0.78)",
            glow: "rgba(245,158,11,0.32)",
        },
    },

    // ── 器物（6）──
    {
        id: "jade",
        category: "craft",
        label: { zh: "温润翡翠", en: "Imperial jade" },
        prompt: "translucent imperial emerald jade stone with subtle organic mineral veining, soft waxy subsurface glow, finely carved polished bevels and refined oriental luxury craftsmanship",
        pbr: { color: "#19a974", metalness: 0.04, roughness: 0.18, transmission: 0.34, ior: 1.66, thickness: 1.2, clearcoat: 0.78, pattern: "marble", bumpScale: 0.015, defaultGloss: 82 },
        swatch: {
            base: "radial-gradient(circle at 30% 26%, #d1fae5 0%, #34d399 30%, #059669 64%, #064e3b 90%, #6ee7b7 100%)",
            highlight: "rgba(220,252,231,0.86)",
            rim: "rgba(110,231,183,0.68)",
        },
    },
    {
        id: "ceramic",
        category: "craft",
        label: { zh: "鎏彩陶瓷", en: "Glazed ceramic" },
        prompt: "fine kiln-fired porcelain glazed ceramic in warm ivory-celadon lustre with smooth glossy clearcoat specular reflections and delicate champagne-gold hairline trim along edges",
        pbr: { color: "#eceae2", metalness: 0.06, roughness: 0.14, clearcoat: 1.0, clearcoatRoughness: 0.06, pattern: "none", defaultGloss: 88 },
        swatch: {
            base: "radial-gradient(circle at 30% 25%, #ffffff 0%, #f4f1ea 32%, #cbd5d1 66%, #64706e 92%, #e6d5a9 100%)",
            highlight: "rgba(255,255,255,0.94)",
            rim: "rgba(230,213,169,0.72)",
        },
    },
    {
        id: "marble",
        category: "craft",
        label: { zh: "雪花大理石", en: "Calacatta marble" },
        prompt: "polished Italian Calacatta white marble stone streaked with delicate warm charcoal-gold natural veins, smooth architectural satin-gloss finish and refined sculptural solidity",
        pbr: { color: "#f3f1ec", metalness: 0.04, roughness: 0.18, clearcoat: 0.72, pattern: "marble", bumpScale: 0.018, defaultGloss: 80 },
        swatch: {
            base: "radial-gradient(circle at 30% 26%, #ffffff 0%, #e7e5e0 34%, #b6b1a8 68%, #57534e 94%, #e5d5b3 100%)",
            highlight: "rgba(255,255,255,0.92)",
            rim: "rgba(219,205,176,0.68)",
        },
    },
    {
        id: "stone",
        category: "craft",
        label: { zh: "浮雕石刻", en: "Carved stone" },
        prompt: "monumental chiseled architectural basalt and travertine stone with crisp carved bevel edges, fine natural mineral micro-grain, dramatic raking shadows and timeless sculptural weight",
        pbr: { color: "#78736d", metalness: 0.02, roughness: 0.84, clearcoat: 0.0, pattern: "stone", bumpScale: 0.06, defaultGloss: 18 },
        swatch: {
            base: "radial-gradient(circle at 30% 28%, #d6d3d1 0%, #a8a29e 34%, #57534e 70%, #292524 94%, #9c958d 100%)",
            highlight: "rgba(245,242,238,0.68)",
            rim: "rgba(214,211,209,0.48)",
        },
    },
    {
        id: "wood",
        category: "craft",
        label: { zh: "胡桃原木", en: "Walnut wood" },
        prompt: "hand-finished American black walnut hardwood with rich warm chocolate-umber wood grain fibers, subtle satin oil sheen, finely sanded chamfered edges and organic craftsmanship warmth",
        pbr: { color: "#6f472b", metalness: 0.02, roughness: 0.5, clearcoat: 0.24, pattern: "wood", bumpScale: 0.042, defaultGloss: 44 },
        swatch: {
            base: "radial-gradient(circle at 30% 26%, #c69668 0%, #835533 36%, #4a2c17 72%, #221208 94%, #a06d44 100%)",
            highlight: "rgba(232,196,158,0.74)",
            rim: "rgba(176,126,84,0.58)",
        },
    },
    {
        id: "lacquer",
        category: "craft",
        label: { zh: "红金烤漆", en: "Red-gold lacquer" },
        prompt: "high-gloss crimson automotive lacquer finish accented with gilded 24K metallic gold bevel trims, deep piano clearcoat reflections and bold festive commercial campaign impact",
        pbr: { color: "#c81d25", metalness: 0.22, roughness: 0.08, clearcoat: 1.0, clearcoatRoughness: 0.04, pattern: "none", defaultGloss: 94 },
        swatch: {
            base: "radial-gradient(circle at 30% 26%, #ff9ea6 0%, #dc2626 32%, #7f1212 68%, #2e0606 88%, #f2c265 100%)",
            highlight: "rgba(255,210,210,0.86)",
            rim: "rgba(245,196,94,0.76)",
        },
    },

    // ── 柔塑（6）──
    {
        id: "inflate",
        category: "soft",
        label: { zh: "充气哑塑", en: "Matte inflated" },
        prompt: "tactile soft-touch satin PVC and matte vinyl balloon material with subtle molded seam creases, smooth broad softbox studio highlights and crisp modern 3D commercial styling",
        pbr: { color: "#f25f7c", metalness: 0.06, roughness: 0.34, clearcoat: 0.38, clearcoatRoughness: 0.28, pattern: "none", defaultGloss: 66 },
        swatch: {
            base: "radial-gradient(circle at 30% 26%, #ffd6a5 0%, #fb7185 38%, #be185d 74%, #500724 95%, #fda4af 100%)",
            highlight: "rgba(255,241,242,0.86)",
            rim: "rgba(253,164,175,0.68)",
        },
    },
    {
        id: "leather",
        category: "soft",
        label: { zh: "头层皮革", en: "Pebbled leather" },
        prompt: "luxury full-grain pebbled calfskin leather with crisp natural organic grain texture, subtle waxed satin sheen along curved edges and tailored saddle-grade tactile richness",
        pbr: { color: "#7c4a2d", metalness: 0.04, roughness: 0.54, clearcoat: 0.18, sheen: 0.4, sheenColor: "#b8825e", pattern: "leather", bumpScale: 0.048, defaultGloss: 42 },
        swatch: {
            base: "radial-gradient(circle at 30% 26%, #c88d65 0%, #864f2f 36%, #4d2915 72%, #211008 94%, #9e6542 100%)",
            highlight: "rgba(230,185,150,0.7)",
            rim: "rgba(176,120,86,0.54)",
        },
    },
    {
        id: "silk",
        category: "soft",
        label: { zh: "丝绸缎面", en: "Satin silk" },
        prompt: "luminous draped mulberry silk satin fabric with liquid pearlescent anisotropic sheen, fluid soft highlights wrapping every contour and haute-couture textile elegance",
        pbr: { color: "#d9c2e8", metalness: 0.18, roughness: 0.3, sheen: 1.0, sheenColor: "#ffffff", clearcoat: 0.16, pattern: "fabric", bumpScale: 0.018, defaultGloss: 70 },
        swatch: {
            base: "radial-gradient(circle at 30% 26%, #ffffff 0%, #e9d5ff 32%, #a855f7 68%, #4c1d95 94%, #f3e8ff 100%)",
            highlight: "rgba(255,255,255,0.92)",
            rim: "rgba(233,213,255,0.74)",
        },
    },
    {
        id: "knit",
        category: "soft",
        label: { zh: "细密针织", en: "Woven knit" },
        prompt: "tactile chunky merino wool knitted textile with distinct interlocking braided yarn loops, cozy fuzzy micro-fibers catching soft rim light and rich handcrafted 3D fabric depth",
        pbr: { color: "#d4c3af", metalness: 0.0, roughness: 0.9, sheen: 0.85, sheenColor: "#f5efe6", pattern: "knit", bumpScale: 0.075, defaultGloss: 12 },
        swatch: {
            base: "radial-gradient(circle at 32% 28%, #f5efe6 0%, #d4c3af 36%, #8f7b66 72%, #473c31 95%, #cbb8a2 100%)",
            highlight: "rgba(250,245,238,0.68)",
            rim: "rgba(212,195,175,0.54)",
        },
    },
    {
        id: "plush",
        category: "soft",
        label: { zh: "软萌毛绒", en: "Velvet plush" },
        prompt: "ultra-soft sculpted short-pile velvet plush fur with dense velvety micro-fibers, dreamy backlit fuzzy silhouette halo and tactile designer-toy warmth",
        pbr: { color: "#f4b9c8", metalness: 0.0, roughness: 0.95, sheen: 1.0, sheenColor: "#ffe4ec", pattern: "fabric", bumpScale: 0.06, defaultGloss: 10 },
        swatch: {
            base: "radial-gradient(circle at 30% 26%, #fff1f5 0%, #f9a8d4 36%, #be5b86 72%, #5c223c 95%, #fbcfe8 100%)",
            highlight: "rgba(255,241,245,0.78)",
            rim: "rgba(251,207,232,0.66)",
        },
    },
    {
        id: "carbon",
        category: "soft",
        label: { zh: "碳纤维纹", en: "Carbon fiber" },
        prompt: "motorsport-grade 3K twill weave carbon fiber composite sealed under a deep glossy automotive clearcoat with crisp geometric fiber reflections and high-tech industrial precision",
        pbr: { color: "#25282f", metalness: 0.36, roughness: 0.18, clearcoat: 0.95, clearcoatRoughness: 0.08, pattern: "carbon", bumpScale: 0.036, defaultGloss: 84 },
        swatch: {
            base: "radial-gradient(circle at 30% 26%, #6b7280 0%, #374151 30%, #171920 68%, #090a0d 92%, #4b5563 100%)",
            highlight: "rgba(209,213,219,0.72)",
            rim: "rgba(156,163,175,0.54)",
        },
    },
] as const;

const VALID_MATERIAL_SCOPES = new Set<AiMaterialScope>(["subject", "mask"]);
const VALID_MATERIAL_TARGETS = new Set<AiMaterialTarget>(["auto", "typography", "object"]);
const VALID_MATERIAL_DEPTHS = new Set<AiMaterialDepth>(["flat", "emboss", "extrude", "inflate"]);
const VALID_MATERIAL_BACKGROUNDS = new Set<AiMaterialBackground>(["keep", "transparent", "studioDark", "studioLight"]);
const VALID_MATERIAL_REF_MODES = new Set<AiMaterialRefMode>(["material", "kv"]);

export function normalizeMaterialParams(value: Partial<AiMaterialParams>): AiMaterialParams {
    const source = value && typeof value === "object" ? value : {};
    const presetRaw = typeof source.preset === "string" ? source.preset.trim() : "";
    const preset = materialPresets.some((item) => item.id === presetRaw) ? presetRaw : "";
    const scope = VALID_MATERIAL_SCOPES.has(source.scope as AiMaterialScope) ? (source.scope as AiMaterialScope) : "subject";
    const target = VALID_MATERIAL_TARGETS.has(source.target as AiMaterialTarget) ? (source.target as AiMaterialTarget) : "auto";
    const depth = VALID_MATERIAL_DEPTHS.has(source.depth as AiMaterialDepth) ? (source.depth as AiMaterialDepth) : "extrude";
    const background = VALID_MATERIAL_BACKGROUNDS.has(source.background as AiMaterialBackground)
        ? (source.background as AiMaterialBackground)
        : "transparent";
    const refMode = VALID_MATERIAL_REF_MODES.has(source.refMode as AiMaterialRefMode) ? (source.refMode as AiMaterialRefMode) : "material";
    const rawGloss = Number(source.gloss);
    const gloss = source.gloss !== undefined && Number.isFinite(rawGloss) ? Math.max(0, Math.min(100, Math.round(rawGloss))) : undefined;
    const rawMetalness = Number(source.metalness);
    const metalness =
        source.metalness !== undefined && Number.isFinite(rawMetalness) ? Math.max(0, Math.min(100, Math.round(rawMetalness))) : undefined;
    const tint = /^#[\da-f]{6}$/i.test(String(source.tint || "").trim()) ? String(source.tint).trim() : "";
    const validEffectIds = new Set(materialSurfaceEffects.map((item) => item.id));
    const effects = Array.isArray(source.effects)
        ? Array.from(new Set(source.effects.filter((id): id is string => typeof id === "string" && validEffectIds.has(id))))
        : [];
    return {
        preset,
        scope,
        target,
        depth,
        gloss,
        metalness,
        tint,
        effects,
        background,
        refMode,
        hasReferenceImage: Boolean(source.hasReferenceImage),
        customPrompt: typeof source.customPrompt === "string" ? source.customPrompt.trim() : "",
    };
}

const MATERIAL_DEPTH_PROMPTS: Record<AiMaterialDepth, string> = {
    flat: "Keep the original surface geometry, silhouette, and profile thickness unchanged without extra 3D extrusion; transform only the physical surface material, micro-texture, and specular finish.",
    emboss: "Apply refined bas-relief surface depth with crisp subtle chamfered bevel edges, tactile elevation, and clean commercial specular highlights along the contours.",
    extrude: "Render with bold commercial key-visual 3D volume (Cinema 4D / Octane Render quality): give flat typography/graphics substantial solid side extrusion depth and sharp chamfered bevels, or give 3D objects crisp sculptural edge definition and rich physical reflections across every plane.",
    inflate: "Render with plump, sculpted 3D inflated volume, smoothly rounded puffed contours, and pillowy studio light wrap while keeping every stroke gap, inner counter, structural seam, and silhouette boundary clean and unmistakable.",
};

function materialGlossPrompt(gloss: number | undefined): string {
    if (gloss === undefined) return "";
    if (gloss <= 20) return "Surface finish roughness: ultra-matte velvety light diffusion with minimal specular glare.";
    if (gloss <= 45) return "Surface finish roughness: refined satin-matte sheen with soft broad micro-highlights.";
    if (gloss <= 72) return "Surface finish roughness: balanced semi-gloss finish with smooth sculpted reflections.";
    if (gloss <= 88) return "Surface finish roughness: high-gloss polished clearcoat with crisp bright specular highlights.";
    return "Surface finish roughness: razor-sharp mirror-gloss polish with intense studio environment reflections.";
}

/**
 * 商业级「材质替换」提示词构造器（纯函数、英文指令）：
 * 全面覆盖中英文字体/Logo 3D 商业立体字、物品/产品实体换材质，以及上传参考图直换材质 / 贴合 KV 氛围。
 */
export function buildAiMaterialPrompt(
    value: Partial<AiMaterialParams>,
    options?: { preferSolidBackdropForMatting?: boolean },
): string {
    const settings = normalizeMaterialParams(value);
    const presetItem = materialPresets.find((item) => item.id === settings.preset);

    const targetClause =
        settings.target === "typography"
            ? "The target is typography / lettering / logo design (Chinese characters, English letters, mixed bilingual text, numerals, punctuation marks, or emblems): strictly preserve every exact stroke geometry, serif/sans-serif terminal, kerning, inner counter, and layout proportion. Strictly forbid misspelling, altering, merging, dropping, or inventing any Chinese strokes or English letters."
            : settings.target === "object"
              ? "The target is a physical product / object / prop / garment / architectural element: strictly preserve its exact 3D form, silhouette, perspective, structural seams, mechanical parts, buttons, labels, proportions, and natural contact shadows while wrapping the new physical material seamlessly across every curved and planar surface."
              : "Strictly preserve the exact silhouette, 3D geometry, proportions, perspective, structural seams, and fine details of the subject in Image 1—whether it is a physical product/object or Chinese/English mixed typography/logo. If text or emblems are present, strictly preserve every Chinese character, English letter, numeral, punctuation mark, stroke, and kerning without misspelling or altering any stroke.";

    const geometryLock =
        settings.scope === "mask"
            ? `Replace ONLY the physical surface material and tactile finish inside the masked region of Image 1; keep everything outside the masked region 100% pixel-identical to Image 1. ${targetClause}`
            : `Transform the main subject in Image 1 into the target physical material. ${targetClause}`;

    const materialCoreParts: string[] = [];
    if (presetItem) {
        materialCoreParts.push(`Target physical material: ${presetItem.prompt}.`);
    }
    if (settings.hasReferenceImage) {
        if (settings.refMode === "kv") {
            materialCoreParts.push(
                "Use Image 2 strictly as a commercial KV poster lighting and atmosphere reference: extract Image 2's color palette, ambient light direction, color temperature, and environmental reflection hues, and map those exact environmental reflections, rim lights, and tonal harmony onto the 3D material surface of Image 1's subject so it integrates seamlessly when composited onto that KV poster. Do NOT copy Image 2's scene objects or text into the output.",
            );
        } else {
            materialCoreParts.push(
                presetItem
                    ? "Use Image 2 as the primary material and surface-texture reference: directly transfer Image 2's physical shader texture, weave/grain pattern, color tone, specular roughness, and surface patina onto Image 1's exact subject geometry, harmonized with the material style above. Never copy Image 2's text, layout, or object shape."
                    : "Use Image 2 strictly as the direct material reference: faithfully extract and transfer Image 2's exact physical material, surface micro-texture, color palette, translucency, specular reflections, and bevel sheen directly onto Image 1's subject/typography geometry. Never copy Image 2's text, object silhouette, or background layout.",
            );
        }
    }
    if (!presetItem && !settings.hasReferenceImage) {
        materialCoreParts.push("Target physical material: refined high-end commercial 3D metallic-glass hybrid finish.");
    }
    if (settings.tint) {
        materialCoreParts.push(`Tint the primary material color cleanly toward ${settings.tint} while keeping realistic physical shading, highlights, and depth.`);
    }
    const glossSentence = materialGlossPrompt(settings.gloss);
    if (glossSentence) {
        materialCoreParts.push(glossSentence);
    }
    if (settings.metalness !== undefined) {
        if (settings.metalness >= 75) {
            materialCoreParts.push("Metallicity: strong pure metallic conductivity with crisp specular environment reflections.");
        } else if (settings.metalness >= 35) {
            materialCoreParts.push("Metallicity: balanced satin metallic sheen blending diffuse body color with metallic edge glints.");
        } else {
            materialCoreParts.push("Metallicity: non-metallic dielectric finish with clean natural diffuse shading and soft Fresnel highlights.");
        }
    }
    if (settings.effects && settings.effects.length > 0) {
        const fxDesc = settings.effects
            .map((id) => materialSurfaceEffects.find((item) => item.id === id)?.prompt)
            .filter(Boolean)
            .join("; ");
        if (fxDesc) {
            materialCoreParts.push(`Craftsmanship surface details: ${fxDesc}.`);
        }
    }
    if (settings.customPrompt) {
        materialCoreParts.push(`Additional custom material & styling details: ${settings.customPrompt}.`);
    }

    const depthPrompt = MATERIAL_DEPTH_PROMPTS[settings.depth];

    let backgroundPrompt = "";
    if (settings.scope === "subject") {
        if (settings.background === "transparent") {
            backgroundPrompt = options?.preferSolidBackdropForMatting
                ? "Isolate the rendered material subject cleanly on a flat, uniform neutral backdrop with crisp contrast against the subject silhouette (no clutter, no floor gradients, no cast background shadows) so it can be extracted cleanly with alpha transparency."
                : "Output on a pure transparent background (true alpha channel PNG) containing ONLY the finished re-materialized subject/typography itself, with crisp anti-aliased edges, zero white halo, zero background clutter, and zero extra backdrop surface—ready for direct commercial KV poster or e-commerce compositing.";
        } else if (settings.background === "studioDark") {
            backgroundPrompt = "Present on a clean, minimal deep charcoal-black commercial studio backdrop with subtle soft falloff that accentuates metallic highlights, crystal refraction, and glowing rim edges.";
        } else if (settings.background === "studioLight") {
            backgroundPrompt = "Present on a clean, minimal soft off-white commercial studio backdrop with balanced studio softbox illumination and refined subtle contact shadow.";
        } else {
            backgroundPrompt = "Preserve the original background tone, layout, and surrounding scene of Image 1, integrating the re-materialized subject naturally with matching contact lighting and shadows.";
        }
    }

    const qualityClose =
        "Commercial key-visual grade 3D PBR rendering (Octane / Redshift quality), ultra-high resolution clarity, razor-sharp crisp edges, physically accurate micro-surface reflections, refractions and shadows, zero blur, zero artifacts. Output one single finished image without watermarks, borders, guides, or added UI labels.";

    const meta = `[material preset:${settings.preset || "ref"} scope:${settings.scope} target:${settings.target} depth:${settings.depth} gloss:${settings.gloss ?? "auto"} tint:${settings.tint || "none"} bg:${settings.scope === "mask" ? "keep" : settings.background} ref:${settings.hasReferenceImage ? settings.refMode : "none"}]`;

    return [geometryLock, materialCoreParts.join(" "), depthPrompt, backgroundPrompt, qualityClose, meta].filter(Boolean).join("\n");
}
