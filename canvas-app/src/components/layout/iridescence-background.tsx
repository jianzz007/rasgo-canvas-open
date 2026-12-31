import { useEffect, useRef } from "react";

const VERTEX_SHADER = `
attribute vec2 a_position;
varying vec2 v_uv;
void main() {
    v_uv = a_position * 0.5 + 0.5;
    gl_Position = vec4(a_position, 0.0, 1.0);
}
`;

// React Bits · Iridescence（支持对比度 / 饱和度 / 亮度精确调色，60fps + 鼠标轻视差）
const FRAGMENT_SHADER = `
precision highp float;
uniform float u_time;
uniform vec2 u_resolution;
uniform vec2 u_mouse;
uniform float u_brightness;
uniform float u_saturation;
uniform float u_contrast;
uniform vec3 u_tint;
varying vec2 v_uv;

void main() {
    float mr = min(u_resolution.x, u_resolution.y);
    vec2 uv = (v_uv * u_resolution * 2.0 - u_resolution) / mr;
    uv += (u_mouse - 0.5) * 0.16;

    float d = -u_time * 0.45;
    float a = 0.0;
    for (float i = 0.0; i < 8.0; i += 1.0) {
        a += cos(i - d - a * uv.x);
        d += sin(uv.y * i + a);
    }
    d += u_time * 0.45;

    vec3 col = vec3(
        cos(uv.x * d) * 0.5 + 0.5,
        cos(uv.y * a) * 0.5 + 0.5,
        cos(a + d) * 0.5 + 0.5
    );
    col = cos(col * cos(vec3(d, a, 2.5)) * 0.5 + 0.5);

    col = clamp((col - 0.5) * u_contrast + 0.5, 0.0, 1.0);
    float luma = dot(col, vec3(0.2126, 0.7152, 0.0722));
    col = clamp(mix(vec3(luma), col, u_saturation), 0.0, 1.0);
    col = clamp(col * u_brightness * u_tint, 0.0, 1.0);
    gl_FragColor = vec4(col, 1.0);
}
`;

type IridescenceBackgroundProps = {
    className?: string;
    brightness?: number;
    saturation?: number;
    contrast?: number;
    tint?: [number, number, number];
    speed?: number;
};

/**
 * 轻量原生 WebGL 液态虹彩动态背景（零外部依赖，组件卸载即释放上下文）。
 * 若环境禁用 WebGL 自动优雅回退为柔和静态渐变；遵循 prefers-reduced-motion 与后台标签暂停。
 */
export function IridescenceBackground({
    className,
    brightness = 1.0,
    saturation = 0.9,
    contrast = 0.98,
    tint = [0.92, 0.96, 1.05],
    speed = 1.0,
}: IridescenceBackgroundProps) {
    const containerRef = useRef<HTMLDivElement>(null);
    const canvasRef = useRef<HTMLCanvasElement>(null);

    useEffect(() => {
        const container = containerRef.current;
        const canvas = canvasRef.current;
        if (!container || !canvas) return;

        const gl = canvas.getContext("webgl", {
            antialias: true,
            alpha: false,
            depth: false,
            stencil: false,
            powerPreference: "low-power",
        });
        if (!gl) return;

        const compile = (type: number, source: string) => {
            const shader = gl.createShader(type);
            if (!shader) return null;
            gl.shaderSource(shader, source);
            gl.compileShader(shader);
            if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
                gl.deleteShader(shader);
                return null;
            }
            return shader;
        };

        const vs = compile(gl.VERTEX_SHADER, VERTEX_SHADER);
        const fs = compile(gl.FRAGMENT_SHADER, FRAGMENT_SHADER);
        if (!vs || !fs) return;

        const program = gl.createProgram();
        if (!program) return;
        gl.attachShader(program, vs);
        gl.attachShader(program, fs);
        gl.linkProgram(program);
        if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
            gl.deleteProgram(program);
            return;
        }

        const buffer = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);

        const aPos = gl.getAttribLocation(program, "a_position");
        const uTime = gl.getUniformLocation(program, "u_time");
        const uRes = gl.getUniformLocation(program, "u_resolution");
        const uMouse = gl.getUniformLocation(program, "u_mouse");
        const uBrightness = gl.getUniformLocation(program, "u_brightness");
        const uSaturation = gl.getUniformLocation(program, "u_saturation");
        const uContrast = gl.getUniformLocation(program, "u_contrast");
        const uTint = gl.getUniformLocation(program, "u_tint");

        let mouseX = 0.5;
        let mouseY = 0.5;
        let targetX = 0.5;
        let targetY = 0.5;

        const onPointerMove = (e: PointerEvent) => {
            const rect = container.getBoundingClientRect();
            if (!rect.width || !rect.height) return;
            targetX = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
            targetY = Math.max(0, Math.min(1, 1 - (e.clientY - rect.top) / rect.height));
        };
        const onPointerLeave = () => {
            targetX = 0.5;
            targetY = 0.5;
        };
        container.addEventListener("pointermove", onPointerMove, { passive: true });
        container.addEventListener("pointerleave", onPointerLeave, { passive: true });

        const resize = () => {
            const dpr = Math.min(window.devicePixelRatio || 1, 2);
            const width = Math.max(1, Math.floor(container.clientWidth * dpr));
            const height = Math.max(1, Math.floor(container.clientHeight * dpr));
            if (canvas.width !== width || canvas.height !== height) {
                canvas.width = width;
                canvas.height = height;
                gl.viewport(0, 0, width, height);
            }
        };
        const ro = new ResizeObserver(resize);
        ro.observe(container);
        resize();

        const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
        const startAt = performance.now();
        let rafId = 0;

        const drawFrame = (now: number) => {
            if (!document.hidden) {
                mouseX += (targetX - mouseX) * 0.08;
                mouseY += (targetY - mouseY) * 0.08;
                const elapsed = reducedMotion ? 1.8 : ((now - startAt) / 1000) * speed;
                gl.useProgram(program);
                gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
                gl.enableVertexAttribArray(aPos);
                gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);
                gl.uniform1f(uTime, elapsed);
                gl.uniform2f(uRes, canvas.width, canvas.height);
                gl.uniform2f(uMouse, mouseX, mouseY);
                gl.uniform1f(uBrightness, brightness);
                gl.uniform1f(uSaturation, saturation);
                gl.uniform1f(uContrast, contrast);
                gl.uniform3f(uTint, tint[0], tint[1], tint[2]);
                gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
            }
            if (!reducedMotion) {
                rafId = requestAnimationFrame(drawFrame);
            }
        };

        rafId = requestAnimationFrame(drawFrame);

        return () => {
            cancelAnimationFrame(rafId);
            ro.disconnect();
            container.removeEventListener("pointermove", onPointerMove);
            container.removeEventListener("pointerleave", onPointerLeave);
            gl.deleteBuffer(buffer);
            gl.deleteProgram(program);
            gl.deleteShader(vs);
            gl.deleteShader(fs);
            gl.getExtension("WEBGL_lose_context")?.loseContext();
        };
    }, [brightness, saturation, contrast, tint[0], tint[1], tint[2], speed]);

    return (
        <div
            ref={containerRef}
            className={className}
            style={{
                background:
                    "radial-gradient(circle at 30% 25%, #dbeafe 0%, #c4b5fd 42%, #93c5fd 72%, #f5d0fe 100%)",
            }}
        >
            <canvas ref={canvasRef} className="block size-full" aria-hidden="true" />
        </div>
    );
}
