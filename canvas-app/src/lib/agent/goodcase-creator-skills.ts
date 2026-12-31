import type { BuiltinSkill } from "@/lib/agent/builtin-skills";

/**
 * GoodCase AI 图像创作者流派 Skill（补齐 https://goodcase.ai/skills?category=image 全部 25 个创作者方法）。
 * 均已改写为适配本画布工具链（read_canvas_image / apply_ops / run_generation）的中文流程，保留原作者与来源署名。
 */
export const GOODCASE_CREATOR_SKILLS: BuiltinSkill[] = [
    {
        name: "漫剧角色肖像",
        description: "AI 漫剧现代男女主半身形象与正侧背设定图，立体骨相与清透棚拍光",
        source: "LearnPrompt/goodcase · 灵感啵啵 · editorial-portrait-composition",
        category: "portrait",
        coverUrl: "/skill-covers/manga-character.webp",
        sampleImages: ["/skill-covers/manga-character.webp"],
        steps: ["定角色人设与微表情", "锁半身机位与手部互动", "用纯白/柔光影棚突出造型"],
        badge: "creator",
        content: `# 漫剧角色肖像（源自 GoodCase · 灵感啵啵）

定位：用于短剧/漫剧现代男女主或萌童角色的初次立绘定妆与后续多集换装复用。

## 三步生成要点
1. **定人物身份与情绪**：写清角色年龄段、立体骨相与神态微表情（如「年轻冷峻男主微抬下颌」「卷发女主从容微笑」），避免笼统「好看」。
2. **景别与手部姿态**：优先半身立绘或「正面特写 + 三视图」横版排版，明确手部自然动作（扶颌、整理袖口、插兜）与看向镜头/侧方的视线。
3. **干净棚拍布光**：默认纯净白底或柔和影棚单色背板，配细腻皮肤纹理与质感面料（香槟丝绸、格纹西装、珍珠发饰），方便后续直接 \`remove_background\` 抠图复用。

## 画布执行
出图后建议直接作为后续分镜的基准角色锚点，经 \`connect_nodes\` 连入下游场景节点。`,
    },
    {
        name: "民族与黑白电影肖像",
        description: "融合民族仪式服饰肌理与好莱坞黑白黑色电影硬光影的戏剧性人物特写",
        source: "LearnPrompt/goodcase · 泡面AIGC · editorial-portrait-composition",
        category: "portrait",
        coverUrl: "/skill-covers/ethnic-noir-portrait.webp",
        sampleImages: ["/skill-covers/ethnic-noir-portrait.webp"],
        steps: ["定人文叙事或黑色电影情绪", "用低机位/薄纱遮面增强张力", "锁硬调明暗反差与岁月质感"],
        badge: "creator",
        content: `# 民族与黑白电影肖像（源自 GoodCase · 泡面AIGC）

定位：擅长两类强情绪人像——① 西部/藏地等高浓度人文民族纪实肖像；② 经典好莱坞黑色电影（Film Noir）黑白复古肖像。

## 创作核心
1. **情绪与道具象征**：用仪式面具、网状黑薄纱遮面、风霜褶皱、低垂视线建立故事感与沧桑/神秘情绪。
2. **机位与遮挡**：运用略仰拍英雄视角或 45° 侧脸特写，借助前景薄纱或帽檐阴影切割面部，避免呆板证件照构图。
3. **高反差光影材质**：黑白线用银盐颗粒 + 强侧硬光制造半面隐入暗影；民族线用高原自然硬天光放大织物刺绣、金属饰品与皮肤岁月纹路。`,
    },
    {
        name: "咖啡馆胶片抓拍",
        description: "自然光咖啡馆生活瞬间与高反差黑白胶片特写，松弛真实且带电影颗粒",
        source: "LearnPrompt/goodcase · aatif_j · editorial-portrait-composition",
        category: "portrait",
        coverUrl: "https://media.goodcase.ai/media/image/case-16c214b85b27.jpg",
        sampleImages: [
            "https://media.goodcase.ai/media/image/case-16c214b85b27.jpg",
            "https://media.goodcase.ai/media/image/case-45ce17868767.jpg",
        ],
        steps: ["捕捉笑意或动态瞬间", "保留环境咖啡馆虚化前景", "叠加胶片颗粒与发丝逆光"],
        badge: "stable",
        content: `# 咖啡馆胶片抓拍（源自 GoodCase · aatif_j）

定位：模拟真实胶片相机在不经意间抓拍的自然人像，告别 AI 摆拍僵硬感。

## 三步方法
1. **松弛真实状态**：描摹人物开怀大笑、低头搅咖啡或随风甩动发丝的瞬间微动作，强调非刻意看镜头的自然神情。
2. **生活环境纵深**：保留木质咖啡桌、暖色小吊灯、玻璃反光或虚化的路人作为前中景衬托，35mm/50mm 适度景深保留空间呼吸。
3. **真实颗粒与光比**：使用窗边自然暖漫射光（或黑白高对比胶片调），允许发丝微乱、自然肤质纹理与柔和胶片噪点。`,
    },
    {
        name: "复古时尚胶片人像",
        description: "黄金时刻暖光、玫瑰与弓箭道具及鹅卵石海滩等胶片感时尚杂志外景人像",
        source: "LearnPrompt/goodcase · dreamydigiarts · editorial-portrait-composition",
        category: "portrait",
        coverUrl: "https://media.goodcase.ai/cases/550553bc17cb.jpg",
        sampleImages: [
            "https://media.goodcase.ai/cases/550553bc17cb.jpg",
            "https://media.goodcase.ai/cases/a223df19c638.jpg",
            "https://media.goodcase.ai/cases/42098516847e.jpg",
            "https://media.goodcase.ai/cases/3addc4b80a44.jpg",
        ],
        steps: ["定户外黄金时刻外景", "融入鲜花或古典道具叙事", "锁复古胶片偏色与浅景深"],
        badge: "creator",
        content: `# 复古时尚胶片人像（源自 GoodCase · dreamydigiarts）

定位：融合 70–90 年代复古时尚刊物感与户外自然实景的氛围感人像。

## 核心做法
1. **外景与道具点题**：选择鹅卵石海滩、湖畔花丛、午后草坡等有质感的外景，搭配单一鲜明道具（白/红玫瑰、古典弓箭、复古帽饰）建立视觉锚点。
2. **姿态张力**：利用拉弓侧身、捧花低眉、倚坐水边等舒展肢体线条，避开直立站桩。
3. **黄金时刻胶片调**：锁定落日前 30 分钟低角度金色逆光/侧逆光，搭配柯达 Portra 式柔和暖黄高光、略带褪色的阴影与自然暗角。`,
    },
    {
        name: "表现主义油画肖像",
        description: "结合写实骨相、松散油画笔触、未完成留白或红底黑墨钢笔的超现实绘画人像",
        source: "LearnPrompt/goodcase · HustleXR · editorial-portrait-composition",
        category: "portrait",
        coverUrl: "/skill-covers/expressionist-portrait-cover.webp",
        sampleImages: [
            "/skill-covers/expressionist-portrait-cover.webp",
            "https://media.goodcase.ai/cases/7f2e8424a64f.jpg",
            "https://media.goodcase.ai/cases/b09928f6cfd7.jpg",
        ],
        steps: ["定写实五官为骨相基石", "选油画厚涂或墨线媒介", "保留未完成笔触呼吸留白"],
        badge: "stable",
        content: `# 表现主义油画肖像（源自 GoodCase · HustleXR）

定位：把经典学院派人物骨相与当代表现主义笔触（厚涂油画、未完成炭笔留白、浓烈单色底墨水插画）结合的艺术人像。

## 创作关键
1. **结构精准 + 局部放飞**：面部关键五官（眼眉/鼻梁/光影交界线）保持写实立体感，肩部、背景与边缘发丝则放开成豪放挥洒的厚涂刮刀或松散素描线。
2. **高对比单色实验**：可采用「高饱和纯红背景 + 精细蓝色/黑色圆珠笔排线」或「暗调金色明暗对比（Chiaroscuro）未完成画布底」制造画廊级张力。
3. **保留画布肌理**：显式写出亚麻画布纹理、颜料堆积厚度与飞溅墨点，杜绝平滑 CG 感。`,
    },
    {
        name: "光纤超现实微距肖像",
        description: "超写实皮肤微距结合发光光纤针织、琥珀粗野主义或黄铜钟表机械的超现实人像",
        source: "LearnPrompt/goodcase · timedoctor_nft · editorial-portrait-composition",
        category: "portrait",
        coverUrl: "https://media.goodcase.ai/cases/2d41c8a49ca7.jpg",
        sampleImages: [
            "https://media.goodcase.ai/cases/2d41c8a49ca7.jpg",
            "https://media.goodcase.ai/cases/58bea0aaa3ef.jpg",
            "https://media.goodcase.ai/cases/c0ed38d9bf20.jpg",
        ],
        steps: ["推近极近距微距特写", "编织高定科幻/机械材质", "锁定单色荧光或琥珀逆光"],
        badge: "creator",
        content: `# 光纤超现实微距肖像（源自 GoodCase · timedoctor_nft）

定位：极具视觉冲击力的超写实（Hyper-realistic）高级概念微距人像，常将高定时装针织、光纤发光丝、蜂巢结构或精密黄铜钟表融入人像。

## 核心规则
1. **极端微距真实感**：100mm 微距镜头贴近面部，清晰呈现虹膜细节、毛孔质感、唇纹与睫毛投影。
2. **材质跨界嫁接**：选定 1 组精密对比材质（如「手工粗针织毛衣穿插微弱青蓝发光光纤」「琥珀色六边形蜂巢礼服」「黄铜齿轮发饰与微缩机械蜂鸟」）。
3. **精密布光**：以材质自身微光（光纤冷光）或深邃琥珀逆光作为主要情绪光源，背景压暗至纯深灰或虚化工业质感。`,
    },
    {
        name: "奢华质感时尚大片",
        description: "豪车、暖调大理石室内或双色高定西装加持的现代奢华时尚杂志摄影",
        source: "LearnPrompt/goodcase · AynahhX · editorial-portrait-composition",
        category: "portrait",
        coverUrl: "https://media.goodcase.ai/cases/ba6c80a6bacb.jpg",
        sampleImages: [
            "https://media.goodcase.ai/cases/ba6c80a6bacb.jpg",
            "https://media.goodcase.ai/cases/274f68007bae.jpg",
            "https://media.goodcase.ai/cases/e576ab1b1499.jpg",
        ],
        steps: ["定松弛倚靠的高级姿态", "铺陈豪车/大理石/皮革环境", "锁暖调电影光泽与真实肤色"],
        badge: "creator",
        content: `# 奢华质感时尚大片（源自 GoodCase · AynahhX）

定位：现代奢侈品广告与时尚刊物风格人像，核心在于「人物姿态松弛 + 环境材质昂贵 + 灯光高级克制」。

## 创作要点
1. **非对称慵懒体态**：让模特自然倚靠黑色豪华轿车车门、厨房大理石中岛或斜靠双色剪裁西装座驾，呈现不刻意的松弛气场。
2. **高质感物料组合**：精确写明双色撞色羊毛西装、亮漆皮革反光、拉丝黄铜、哑光胡桃木或暖调室内软装。
3. **摄影机参数**：35mm/50mm 中景环境人像，保留金属与玻璃的高级反射高光和真实自然肤质。`,
    },
    {
        name: "保真换装戏剧人像",
        description: "严格锁定参考图面部身份，完成雪景冬装、波浪深红丝绸礼服或情绪道具重塑",
        source: "LearnPrompt/goodcase · Elvorya · editorial-portrait-composition",
        category: "portrait",
        coverUrl: "https://media.goodcase.ai/cases/398894baaf37.jpg",
        sampleImages: [
            "https://media.goodcase.ai/cases/398894baaf37.jpg",
            "https://media.goodcase.ai/cases/a5332fc222a7.jpg",
            "https://media.goodcase.ai/cases/b3c8d54db8e7.jpg",
        ],
        steps: ["连线参考图锁定五官特征", "彻底重塑高定服饰与戏剧道具", "匹配雪景或剧院级顶光氛围"],
        badge: "creator",
        content: `# 保真换装戏剧人像（源自 GoodCase · Elvorya）

定位：强参考图依赖的高戏剧性人像再创作——在不改变本人五官的前提下，切换到截然不同的奢华冬装、雕塑感丝绸礼服或象征性戏剧场景。

## 画布执行铁律
1. **必须先连线参考图**：使用 \`connect_nodes\` 把用户人像节点连到目标生成节点，并在提示词开头显式声明「严格保留参考图人物五官、脸型与神态特征不变」。
2. **戏剧化服装与反差**：用大面积波浪剪裁的深红真丝缎面、毛领冬季大衣配飘雪，或「悲伤面庞手持欢笑面具」的强烈情绪反差制造视觉记忆。
3. **出图复核**：用 \`read_canvas_image\` 对比参考图五官相似度，有轻微漂移立即在原节点微调提示词重跑。`,
    },
    {
        name: "日光露台户外人像",
        description: "金色夕阳露台花园、水岸米白西装或棚拍双连肖像，兼具清透日光感与全身穿搭展示",
        source: "LearnPrompt/goodcase · Lianaalane · editorial-portrait-composition",
        category: "portrait",
        coverUrl: "https://media.goodcase.ai/cases/89d4fa51807b.jpg",
        sampleImages: [
            "https://media.goodcase.ai/cases/89d4fa51807b.jpg",
            "https://media.goodcase.ai/cases/64791879a4ca.jpg",
        ],
        steps: ["选定全身穿搭与连线参考图", "安排夕阳露台/水岸或双格棚拍", "锁暖金色自然轮廓光"],
        badge: "creator",
        content: `# 日光露台户外人像（源自 GoodCase · Lianaalane）

定位：兼顾人物脸部保真与全身日常高街/度假穿搭展示的清透日光肖像（也支持同人物棚拍双联对比）。

## 核心步骤
1. **全身构图比例**：明确竖版 3:4 / 9:16 全身机位，从鞋履到发丝完整呈现穿搭版型（如宝蓝针织衫配牛仔裤、米白亚麻西装）。
2. **清透户外场景**：安排在金色夕阳照射的石砌露台花园、波光粼粼的水岸栈道或纯净棚拍双分屏。
3. **自然日光通透感**：强调温暖斜阳在发丝与肩头镀出的金边，皮肤保持健康通透的自然光泽。`,
    },
    {
        name: "RAW自然光写实人像",
        description: "智能手机随拍或单反 RAW 级超写实人像，还原雀斑肌理、日常厨房光与零修图呼吸感",
        source: "LearnPrompt/goodcase · saniaspeaks_ · editorial-portrait-composition",
        category: "portrait",
        coverUrl: "https://media.goodcase.ai/cases/f26cc47834e6.jpg",
        sampleImages: [
            "https://media.goodcase.ai/cases/f26cc47834e6.jpg",
            "https://media.goodcase.ai/cases/8af1fb4e08e3.jpg",
        ],
        steps: ["禁用影楼精修与AI磨皮词", "指定手机直出或DSLR RAW视角", "保留雀斑毛孔与日常杂物细节"],
        badge: "creator",
        content: `# RAW自然光写实人像（源自 GoodCase · saniaspeaks_）

定位：专门对抗「假滑 AI 脸」，产出极像真实相机直出、甚至带着轻微手机生活感的超写实人像。

## 关键秘诀
1. **媒介声明前置**：开篇写明「未经修图的单反 RAW 实拍」或「现代厨房里的自然光智能手机抓拍照片」。
2. **真实瑕疵与肌理**：显式描述「脸颊细小雀斑、自然唇纹、未完全梳理的碎发、微油光泽或眼睛虹膜血丝反光」，明确禁止磨皮和影楼柔光。
3. **生活化布光**：只用单侧日常窗户自然光或厨房顶灯环境光，背景保留真实但不抢镜的生活气息。`,
    },
    {
        name: "漫画影子胶片",
        description: "Y2K 日本街头傻瓜相机抓拍、雾气草地艺术片，或阳光下投影变成涂鸦漫画的奇趣人像",
        source: "LearnPrompt/goodcase · Taaruk_ · editorial-portrait-composition",
        category: "portrait",
        coverUrl: "https://media.goodcase.ai/media/image/y2k-ce804684d94d.jpg",
        sampleImages: [
            "https://media.goodcase.ai/media/image/y2k-ce804684d94d.jpg",
            "https://media.goodcase.ai/media/image/case-5fe2c52283f0.jpg",
        ],
        steps: ["定Y2K傻瓜机或实景叠涂鸦", "抓拍随性欢快街头互动", "锁闪光灯直打与暖色胶片味"],
        badge: "stable",
        content: `# 漫画影子胶片（源自 GoodCase · Taaruk_）

定位：年轻、轻快且极具创意网感的生活人像——包含「Y2K 傻瓜相机街头抓拍」「雾气草地诗意胶片」以及「现实主体投出二次元手绘涂鸦影子」的趣味混搭。

## 玩法要点
1. **影子趣味转换**（混搭分支）：在黄金时刻长影场景中，让女孩或猫咪投在地面的真实影子变成俏皮的黑白/荧光手绘漫画涂鸦形象。
2. **Y2K 街头直拍**：模拟 2000 年代日本街头傻瓜胶片机质感，使用机顶直打闪光灯、轻微动态模糊与随性大笑抓拍。
3. **氛围草地胶片**：阴天微雾的广袤草地，人物穿着宽松浅色衣裙随风转身，呈现自然清冷的日系写真色调。`,
    },
    {
        name: "漫剧人物海报",
        description: "现代亚洲男女主高颜值立绘海报，突出锋利立体骨相、精致五官与高级棚拍质感",
        source: "LearnPrompt/goodcase · 灵感啵啵 · poster-information-hierarchy",
        category: "poster",
        coverUrl: "/skill-covers/manga-poster.webp",
        sampleImages: ["/skill-covers/manga-poster.webp"],
        steps: ["定男/女主骨相与妆造定调", "留出海报上下标题负空间", "用纯白/冷灰影棚光凸显轮廓"],
        badge: "stable",
        content: `# 漫剧人物海报（源自 GoodCase · 灵感啵啵）

定位：用于竖版剧集封面、人物定妆海报与宣发单人卡。

## 三步海报法
1. **人物颜值与气场锚定**：细致刻画人物面部骨相（如下颌线、眉眼距、眼神穿透力）与精致妆发造型（衬衫领带、格纹西装或礼服珠饰）。
2. **海报构图留白**：人物居中偏下三分之二，顶部留出 25%~30% 纯净浅灰或纯白呼吸空间，方便后续加剧名 Logo。
3. **影棚轮廓光**：主柔光箱照亮面部立体度，侧后方加一束干净轮廓光分离发丝与纯色背景。`,
    },
    {
        name: "落日和纸拼贴海报",
        description: "罪恶城落日复古色调、单板雪山杂志封面或精巧和纸胶带层叠城市剪影海报",
        source: "LearnPrompt/goodcase · Goodmanprotocol · poster-information-hierarchy",
        category: "poster",
        coverUrl: "/skill-covers/washi-sunset-collage-4.webp",
        sampleImages: [
            "/skill-covers/washi-sunset-collage-4.webp",
            "https://media.goodcase.ai/cases/c8c602d1e0bf.jpg",
            "https://media.goodcase.ai/cases/a014eee8a6c5.jpg",
        ],
        steps: ["定杂志封面或和纸胶带主题", "铺高张力落日粉紫/雪白对比", "排版粗体标题与半影旅行拼贴"],
        badge: "stable",
        content: `# 落日和纸拼贴海报（源自 GoodCase · Goodmanprotocol）

定位：极具潮流编辑感与手工拼贴魅力的竖版视觉海报，覆盖「复古落日霓虹人物」「极限运动杂志封面」「和纸胶带剪影城市」。

## 三条精选路线
1. **落日复古海报**：橙粉至紫罗兰落日天空渐变，前景人物戴墨镜穿热带花衬衫，搭配粗体复古杂志抬头（参考参考图五官保真）。
2. **和纸胶带拼贴（Washi Tape Collage）**：把城市地标或旅行剪影用一条条带手撕毛边、半透明图案的日本和纸胶带层叠贴出，保留胶带重叠透光感。
3. **半影半印拼贴**：把原摄影切片、邮票戳记与粗颗粒网点印刷拼合在同一张纸面网格上。`,
    },
    {
        name: "包豪斯旅行海报",
        description: "包豪斯极简几何架构、半影调建筑拼贴与 3D 立体排版融合的高级旅行杂志海报",
        source: "LearnPrompt/goodcase · Naiknelofar788 · poster-information-hierarchy",
        category: "poster",
        coverUrl: "https://media.goodcase.ai/cases/ae36bf89c941.jpg",
        sampleImages: [
            "https://media.goodcase.ai/cases/ae36bf89c941.jpg",
            "/skill-covers/bauhaus-travel-2.webp",
            "https://media.goodcase.ai/cases/8c0399f19880.jpg",
            "https://media.goodcase.ai/cases/d0308655dad9.jpg",
        ],
        steps: ["用几何块面抽象地标建筑", "严控红黄蓝/暖沙有限色板", "嵌入瑞士/包豪斯网格排版"],
        badge: "creator",
        content: `# 包豪斯旅行海报（源自 GoodCase · Naiknelofar788）

定位：适合城市文旅、建筑专题、生活方式展览的极简现代主义（Modernist / Bauhaus）竖版海报。

## 设计铁律
1. **几何极简化**：把复杂建筑或旅行地标提炼为纯净的半圆、拱门、斜切三角与直线透视，去掉多余碎细节。
2. **有限印刷色板**：全图严格控制在 3~4 个哑光专色内（如包豪斯红、钴蓝、暖米白、炭黑），可用粗网点（Halftone）制造复古丝网印刷肌理。
3. **网格与穿插排版**：地名大字与几何色块按严格水平/垂直对齐线排布，可做轻度文字与前景建筑层叠穿插。`,
    },
    {
        name: "平面展览与双联海报",
        description: "大胆几何构成的当代平面展海报，以及摄影实景与黑白手绘上下对照的双联海报",
        source: "LearnPrompt/goodcase · ChillaiKalan__ · poster-information-hierarchy",
        category: "poster",
        coverUrl: "https://media.goodcase.ai/cases/1a97078e86d9.jpg",
        sampleImages: [
            "https://media.goodcase.ai/cases/1a97078e86d9.jpg",
            "https://media.goodcase.ai/cases/3eaa7367596a.jpg",
            "https://media.goodcase.ai/cases/9a5b3bf2a127.jpg",
        ],
        steps: ["确定几何图形或双联分屏结构", "强化暖阳实拍与手绘线稿反差", "控制网格节奏与标题留白"],
        badge: "creator",
        content: `# 平面展览与双联海报（源自 GoodCase · ChillaiKalan__）

定位：当代美术馆展览海报与「摄影 ↔ 手绘」上下双联对比海报。

## 方法要点
1. **展览平面线**：大胆使用大尺寸色块切割、负空间错视与极简几何符号，只保留最核心的展名与日期排版点缀。
2. **双联对照线**：若有参考实景照，用 \`connect_nodes\` 连入，设定上下等分或 6:4 分屏——一侧保留暖阳实拍照片，另一侧精确对应同一构图的干净黑白钢笔/水彩手绘插画。`,
    },
    {
        name: "摄影转几何插画海报",
        description: "把上传照片重构为竖版分栏海报、图解注释版画，或极具设计感的静物几何抽象海报",
        source: "LearnPrompt/goodcase · Sairah_0 · poster-information-hierarchy",
        category: "poster",
        coverUrl: "https://media.goodcase.ai/cases/0f82065f8f73.jpg",
        sampleImages: [
            "https://media.goodcase.ai/cases/0f82065f8f73.jpg",
            "https://media.goodcase.ai/cases/458f3937d0b1.jpg",
            "https://media.goodcase.ai/cases/47eec88d89ee.jpg",
        ],
        steps: ["连线原图并拆解几何结构", "选分栏对照或静物抽象重构", "配合适留白与杂志级细线边框"],
        badge: "creator",
        content: `# 摄影转几何插画海报（源自 GoodCase · Sairah_0）

定位：擅长将一张普通生活或静物摄影（通过画布连线传入）转译成高级杂志分栏海报、带图解引线的科普设计图，或几何抽象艺术海报。

## 核心规则
1. **静物几何重构**：从参考静物（如切开的石榴与条纹桌布）提取色彩与基本形态，重新用极简扁平色块、锐利阴影与粗颗粒纸面排版成 3:4 独立艺术海报。
2. **图解/双联分栏**：上下或左右并置「原始实拍」与「插画/结构拆解图」，用干净细线和英文/中文图注框串联视觉逻辑。`,
    },
    {
        name: "旅行手账分割海报",
        description: "上实景下瑞士平面几何插画的复古分割海报，以及手绘涂鸦注记风格的旅行手账海报",
        source: "LearnPrompt/goodcase · Taaruk_ · poster-information-hierarchy",
        category: "poster",
        coverUrl: "https://media.goodcase.ai/cases/8ba3f223f481.jpg",
        sampleImages: [
            "https://media.goodcase.ai/cases/8ba3f223f481.jpg",
            "https://media.goodcase.ai/cases/c1150d301fa7.jpg",
            "https://media.goodcase.ai/cases/e8b070b4e660.jpg",
        ],
        steps: ["连线旅行照片作视觉底稿", "选瑞士网格分割或手绘手账风", "加手写箭头路线与城市细节剪贴"],
        badge: "creator",
        content: `# 旅行手账分割海报（源自 GoodCase · Taaruk_）

定位：把旅行风景照（如香港维港、老街招牌、山海铁路）变成「极简手绘手账海报」或「上照片下包豪斯/瑞士平面分割海报」。

## 创作两板斧
1. **手绘旅行手账风**：把整张街景转译为温润的手绘水彩淡彩 + 钢笔线稿，周边点缀手写体地名标签、微缩涂鸦路线箭头、邮票印章与米白手账纸纹。
2. **瑞士平面分割风**：采用利落垂直/水平分割，上半保留做旧胶片照片原图，下半以同场景提炼出的包豪斯几何色块与瑞士网格排版收底。`,
    },
    {
        name: "单墨网点植物版画",
        description: "薄荷绿、深青或紫罗兰单墨高对比度网点像素印刷风的洛可可植物/蝴蝶装饰海报",
        source: "LearnPrompt/goodcase · v92388375-gif · poster-information-hierarchy",
        category: "poster",
        coverUrl: "https://media.goodcase.ai/media/image/pixel-style-poster-velvet-grapes-reconstructed.png",
        sampleImages: [
            "https://media.goodcase.ai/media/image/pixel-style-poster-velvet-grapes-reconstructed.png",
            "https://media.goodcase.ai/media/image/pixel-style-poster-quiet-flight-reconstructed.png",
        ],
        steps: ["选定单一主题专色与奶白纸底", "用有序点阵抖动替代平滑渐变", "构图采用对称洛可可植物框架"],
        badge: "stable",
        content: `# 单墨网点植物版画（源自 GoodCase · v92388375-gif）

定位：辨识度极高的「复古像素点阵抖动（Bayer Dithering / Halftone）+ 洛可可植物花卉版画」海报流派。

## 关键配方
1. **严格单墨专色**：全图只用 **1 种浓郁油墨专色**（如天鹅绒紫罗兰、深孔雀青、薄荷墨绿）印在温润奶白/象牙白特种纸上。
2. **点阵抖动明暗**：明暗过渡**禁止使用平滑高斯渐变**，必须显式写出「Ordered pixel dithering & coarse halftone dots（有序像素抖动与粗网点版画质感）」。
3. **优雅植物构图**：以饱满的葡萄藤、夜百合、凤尾蝶等自然意象做上下对称或中心团簇构图，顶部配细衬线古典小标题与极简细线框。`,
    },
    {
        name: "角色档案与极简黑墨",
        description: "专业角色设定集（Character Archive）、3D 名人漫画与极简留白黑墨插画模板",
        source: "LearnPrompt/goodcase · azed_ai · character-style-consistency",
        category: "portrait",
        coverUrl: "https://media.goodcase.ai/cases/78eed031ac37.jpg",
        sampleImages: [
            "https://media.goodcase.ai/cases/78eed031ac37.jpg",
            "https://media.goodcase.ai/cases/3b100bae7f8d.jpg",
            "https://media.goodcase.ai/cases/ee3c06637788.jpg",
            "/skill-covers/character-archive-ink-4.webp",
        ],
        steps: ["先定档案板或极简黑墨模板", "拆解主立绘+局部配饰网格", "严格统一线条粗细或3D质感"],
        badge: "creator",
        content: `# 角色档案与极简黑墨（源自 GoodCase · azed_ai）

定位：覆盖高完成度的多模版角色视觉产出——包含「Character Archive 角色设定档案板」「极简纯黑墨水线条插画」「超现实高定插画」与「3D 夸张漫画像」。

## 使用方式
1. **角色设定档案板**：采用浅米/纯白档案馆网格排版，左侧放全身主立绘，右侧拆出 3~4 个局部特写（手势、配饰、背包、表情徽章）并附极简编号标注。
2. **极简黑墨插画**：仅用干练灵动的纯黑墨线在大量纯白负空间上勾勒人物或动物轮廓，允许局部用单一墨块压重，追求一笔到位的松弛感。`,
    },
    {
        name: "混合3D动漫角色",
        description: "90 年代怀旧 2D 电影动漫、光泽感 3D 矢量混合风与双色调复古美漫英雄插画",
        source: "LearnPrompt/goodcase · HustleXR · character-style-consistency",
        category: "portrait",
        coverUrl: "/skill-covers/hybrid-3d-anime-cover.webp",
        sampleImages: [
            "/skill-covers/hybrid-3d-anime-cover.webp",
            "https://media.goodcase.ai/cases/64b6032d791a.jpg",
            "https://media.goodcase.ai/cases/f0925c8acc1e.jpg",
        ],
        steps: ["定90年代动漫或3D矢量混合风", "强化干净线稿与高光渐变反差", "用强单侧戏剧光凸显角色张力"],
        badge: "creator",
        content: `# 混合3D动漫角色（源自 GoodCase · HustleXR）

定位：风格化极其鲜明的动漫与潮流角色插画体系，包含「90 年代剧场版赛璐璐动漫」「光泽 3D 结合扁平矢量流体」「半写实强光美漫英雄」。

## 风格锁
1. **90s 电影动漫线**：强调干净纤细的手绘感线稿、柔和赛璐璐明暗渐变、怀旧电影胶片噪点与大广角透视。
2. **3D × 扁平矢量混合**：主体采用带陶瓷/树脂光泽的 3D 立体塑造，周围配以鲜艳流畅的扁平矢量抽象飘带与几何图形，形成潮流盲盒或潮牌视觉。
3. **美漫强光英雄**：硬朗排线阴影 + 剧烈单侧冷暖强光，呈现强动作张力。`,
    },
    {
        name: "导演氛围电影静帧",
        description: "维伦纽瓦末世尺度、王家卫极暖抽帧长曝光与岩井俊二盛夏逆光等大师级电影截帧",
        source: "LearnPrompt/goodcase · 赵一帆_ · cinematic-film-still",
        category: "workflow",
        coverUrl: "/skill-covers/director-film-still.webp",
        sampleImages: ["/skill-covers/director-film-still.webp"],
        steps: ["先定导演美学流派与尺度感", "定快门速度/长曝光或极端单色", "抓拍有前因后果的叙事瞬间"],
        badge: "stable",
        content: `# 导演氛围电影静帧（源自 GoodCase · 赵一帆_）

定位：直接调用经典电影导演的视觉语法，用「建筑尺度 + 单一极端光色 + 快门时间感」拍出令人过目难忘的单帧电影大片。

## 三大经典流派模板
1. **维伦纽瓦尺度感**：巨大粗野主义混凝土穹顶或橙色辐射尘暴废墟，仅用一束顶光罩住中心极其渺小的人影，靠极端尺度反差制造史诗感。
2. **王家卫时间流逝**：街头人潮与车灯用慢快门拖出绚烂光带，唯独中心主角纹丝不动；或夕阳穿窗把整面空墙烧成近乎过曝的琥珀暖金。
3. **岩井俊二盛夏青春**：雨雾隧道或稻田土路上并肩骑行/推车的少年剪影，空气充满潮湿水汽与清透逆光晕染。

## 画布执行
生成 \`16:9\` 或 \`21:9\` 剧照后，可直接作为首帧接入视频节点延伸成短片。`,
    },
    {
        name: "照片童话手绘对照",
        description: "保留参考照片本体，将周围延伸或对半转译为手绘童话插画与几何抽象对照图",
        source: "LearnPrompt/goodcase · Sairah_0 · photo-reinterpretation-diptych",
        category: "poster",
        coverUrl: "https://media.goodcase.ai/cases/08837f08f19a.jpg",
        sampleImages: [
            "https://media.goodcase.ai/cases/08837f08f19a.jpg",
            "https://media.goodcase.ai/cases/82c51c602df3.jpg",
            "https://media.goodcase.ai/cases/9cb0dffaf703.jpg",
        ],
        steps: ["连线原图并锁定保留区域", "选定童话水彩或几何分栏样式", "保持两半画面透视自然衔接"],
        badge: "creator",
        content: `# 照片童话手绘对照（源自 GoodCase · Sairah_0）

定位：把日常实拍照片变成温馨或充满想象力的「照片流入手绘童话」「暖阳家庭记忆剪贴画」或「照片 ↔ 几何抽象上下对照图」。

## 核心执行
1. **参考图连线**：必须用 \`connect_nodes\` 把用户照片连进生成节点，明确规定原照片中的关键人物或场景区域必须忠实保留。
2. **无缝融合或严格分栏**：
   - **流出融合**：照片画面边缘如水彩般化开，自然延伸出铅笔淡彩童话树屋、小动物或星河手绘线条；
   - **上下对照**：3:4 竖版对半分割，上方保留原摄影，下方精准重构为低饱和色块或几何抽象拼贴。`,
    },
];
