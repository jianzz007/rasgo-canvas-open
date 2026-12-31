import { App, Modal } from "antd";
import { Eye, EyeOff, LoaderCircle, X } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { useLocation, useNavigate } from "react-router-dom";

import { IridescenceBackground } from "@/components/layout/iridescence-background";
import { TurnstileWidget, preloadTurnstileScript } from "@/components/layout/turnstile-widget";
import { registerWithEmail, resetPasswordWithEmail, sendRegisterCode, sendResetPasswordCode } from "@/services/api/auth";
import { cn } from "@/lib/utils";
import { useAuthModalStore } from "@/stores/use-auth-modal-store";
import { useSettingsStore } from "@/stores/use-settings-store";
import { useThemeStore } from "@/stores/use-theme-store";
import { useUserStore } from "@/stores/use-user-store";

const FIELD_CLASS =
    "rasgo-auth-input h-[42px] w-full rounded-[10px] border border-transparent bg-[#f3f3f5] px-3.5 text-[13.5px] text-neutral-950 placeholder:text-neutral-400 outline-none transition-colors focus:border-black/15 focus:bg-[#ededf0] dark:bg-[#22242c] dark:text-[#eceef2] dark:placeholder:text-[#6c717e] dark:focus:border-white/20 dark:focus:bg-[#292c36]";

/**
 * 全局左右双栏登录弹窗（即梦风 C 端视觉，首页原地登录不跳页）。
 * - 左栏：纯视觉氛围图（dashboard-banner.webp）+ 底部极简品牌锁排
 * - 右栏：顶部品牌标 + 欢迎大标题 + 无外置标签的填充式圆角输入框 + 状态感知主按钮
 * - 若命中 mustChangePassword，原地切到同款 C 端视觉的强制改密步骤，全程零跳页。
 */
export function LoginModal() {
    const { t } = useTranslation();
    const { message } = App.useApp();
    const navigate = useNavigate();
    const location = useLocation();
    const dark = useThemeStore((state) => state.theme === "dark");

    const open = useAuthModalStore((state) => state.open);
    const mode = useAuthModalStore((state) => state.mode);
    const reason = useAuthModalStore((state) => state.reason);
    const openForcedPasswordModal = useAuthModalStore((state) => state.openForcedPasswordModal);
    const closeAuthModal = useAuthModalStore((state) => state.closeAuthModal);
    const consumeSuccessAction = useAuthModalStore((state) => state.consumeSuccessAction);

    const isReady = useUserStore((state) => state.isReady);
    const user = useUserStore((state) => state.user);
    const isLoading = useUserStore((state) => state.isLoading);
    const login = useUserStore((state) => state.login);
    const logout = useUserStore((state) => state.logout);
    const setSession = useUserStore((state) => state.setSession);
    const changePassword = useUserStore((state) => state.changePassword);
    const allowPublicRegister = useSettingsStore((state) => Boolean(state.settings?.allowPublicRegister));
    const turnstileSiteKey = useSettingsStore((state) => String(state.settings?.turnstileSiteKey || ""));

    const [panel, setPanel] = useState<"login" | "register" | "reset">("login");
    const [turnstileToken, setTurnstileToken] = useState("");
    const [turnstileResetKey, setTurnstileResetKey] = useState(0);
    const [turnstileHint, setTurnstileHint] = useState("");
    const [loginRequireCaptcha, setLoginRequireCaptcha] = useState(false);
    const [username, setUsername] = useState("");
    const [password, setPassword] = useState("");
    const [showPassword, setShowPassword] = useState(false);
    const [errorText, setErrorText] = useState("");

    const [regEmail, setRegEmail] = useState("");
    const [regCode, setRegCode] = useState("");
    const [regUsername, setRegUsername] = useState("");
    const [regPassword, setRegPassword] = useState("");
    const [regShowPassword, setRegShowPassword] = useState(false);
    const [regSending, setRegSending] = useState(false);
    const [regSubmitting, setRegSubmitting] = useState(false);
    const [regCooldown, setRegCooldown] = useState(0);
    const [regErrorText, setRegErrorText] = useState("");

    const [resetEmail, setResetEmail] = useState("");
    const [resetCode, setResetCode] = useState("");
    const [resetNewPassword, setResetNewPassword] = useState("");
    const [resetShowPassword, setResetShowPassword] = useState(false);
    const [resetSending, setResetSending] = useState(false);
    const [resetSubmitting, setResetSubmitting] = useState(false);
    const [resetCooldown, setResetCooldown] = useState(0);
    const [resetErrorText, setResetErrorText] = useState("");

    const [oldPassword, setOldPassword] = useState("");
    const [newPassword, setNewPassword] = useState("");
    const [confirmPassword, setConfirmPassword] = useState("");
    const [showNewPassword, setShowNewPassword] = useState(false);
    const [pwdSubmitting, setPwdSubmitting] = useState(false);
    const [pwdErrorText, setPwdErrorText] = useState("");

    const usernameInputRef = useRef<HTMLInputElement>(null);
    const newPasswordInputRef = useRef<HTMLInputElement>(null);

    // 仅在真正需要安全验证时（注册/找回密码，或登录失败达阈值后）才预热 Turnstile 脚本，
    // 避免国内普通用户正常打开登录框时触发不必要的外部脚本请求与卡顿。
    useEffect(() => {
        if (!turnstileSiteKey || !open) return;
        if (panel !== "login" || loginRequireCaptcha) {
            preloadTurnstileScript();
        }
    }, [turnstileSiteKey, open, panel, loginRequireCaptcha]);

    // 刷新页面时若当前会话仍需强制改密，直接在当前页拉起强制改密弹窗，防止绕过。
    useEffect(() => {
        if (!isReady || !user?.mustChangePassword) return;
        if (location.pathname === "/change-password") return;
        if (!open || mode !== "change-password") {
            openForcedPasswordModal();
        }
    }, [isReady, location.pathname, mode, open, openForcedPasswordModal, user?.mustChangePassword]);

    // 关闭时重置状态，避免再次打开残留旧值或错误文案。
    useEffect(() => {
        if (!open) {
            setPanel("login");
            setUsername("");
            setPassword("");
            setShowPassword(false);
            setErrorText("");
            setRegEmail("");
            setRegCode("");
            setRegUsername("");
            setRegPassword("");
            setRegShowPassword(false);
            setRegErrorText("");
            setRegCooldown(0);
            setResetEmail("");
            setResetCode("");
            setResetNewPassword("");
            setResetShowPassword(false);
            setResetErrorText("");
            setResetCooldown(0);
            setTurnstileToken("");
            setTurnstileHint("");
            setLoginRequireCaptcha(false);
            setOldPassword("");
            setNewPassword("");
            setConfirmPassword("");
            setShowNewPassword(false);
            setPwdErrorText("");
            return;
        }
        const timer = window.setTimeout(() => {
            if (mode === "login") usernameInputRef.current?.focus();
            else newPasswordInputRef.current?.focus();
        }, 60);
        return () => window.clearTimeout(timer);
    }, [mode, open]);

    useEffect(() => {
        if (regCooldown <= 0) return;
        const timer = window.setTimeout(() => setRegCooldown((v) => Math.max(0, v - 1)), 1000);
        return () => window.clearTimeout(timer);
    }, [regCooldown]);

    useEffect(() => {
        if (resetCooldown <= 0) return;
        const timer = window.setTimeout(() => setResetCooldown((v) => Math.max(0, v - 1)), 1000);
        return () => window.clearTimeout(timer);
    }, [resetCooldown]);

    const finishAndResume = () => {
        const { onSuccess, redirectTo } = consumeSuccessAction();
        if (redirectTo && redirectTo !== location.pathname + location.search) {
            navigate(redirectTo, { replace: true });
            return;
        }
        onSuccess?.();
    };

    const canSubmitLogin = Boolean(username.trim()) && Boolean(password) && !isLoading;
    const canSubmitRegister = Boolean(regEmail.trim()) && /^\d{6}$/.test(regCode.trim()) && Boolean(regUsername.trim()) && regPassword.length >= 8 && !regSubmitting;
    const canSubmitReset = Boolean(resetEmail.trim()) && /^\d{6}$/.test(resetCode.trim()) && resetNewPassword.length >= 8 && !resetSubmitting;
    const canSubmitPwd = Boolean(oldPassword) && newPassword.length >= 8 && Boolean(confirmPassword) && !pwdSubmitting;

    useEffect(() => {
        if (turnstileToken && turnstileHint) setTurnstileHint("");
    }, [turnstileToken, turnstileHint]);

    const bumpTurnstileReset = () => {
        if (!turnstileSiteKey) return;
        setTurnstileToken("");
        setTurnstileHint("");
        setTurnstileResetKey((v) => v + 1);
    };

    const handleSendRegisterCode = async () => {
        if (regSending || regCooldown > 0) return;
        const email = regEmail.trim();
        if (!email) {
            setRegErrorText("请填写邮箱地址");
            return;
        }
        if (turnstileSiteKey && !turnstileToken) {
            setTurnstileHint("请完成下方安全验证后继续");
            return;
        }
        setTurnstileHint("");
        setRegErrorText("");
        setRegSending(true);
        try {
            const res = await sendRegisterCode(email, turnstileToken || undefined);
            setRegCooldown(res?.cooldownSec || 60);
            bumpTurnstileReset();
            message.success(res?.devMode ? "验证码已打印在测试服务端控制台" : "验证码已发送至您的邮箱");
        } catch (error) {
            bumpTurnstileReset();
            setRegErrorText(error instanceof Error ? error.message : "发送验证码失败");
        } finally {
            setRegSending(false);
        }
    };

    const handleSendResetCode = async () => {
        if (resetSending || resetCooldown > 0) return;
        const email = resetEmail.trim();
        if (!email) {
            setResetErrorText("请填写邮箱地址");
            return;
        }
        if (turnstileSiteKey && !turnstileToken) {
            setTurnstileHint("请完成下方安全验证后继续");
            return;
        }
        setTurnstileHint("");
        setResetErrorText("");
        setResetSending(true);
        try {
            const res = await sendResetPasswordCode(email, turnstileToken || undefined);
            setResetCooldown(res?.cooldownSec || 60);
            bumpTurnstileReset();
            message.success(res?.devMode ? "验证码已打印在测试服务端控制台" : "若该邮箱已注册，验证码已发送");
        } catch (error) {
            bumpTurnstileReset();
            setResetErrorText(error instanceof Error ? error.message : "发送验证码失败");
        } finally {
            setResetSending(false);
        }
    };

    const handleResetSubmit = async (event: FormEvent) => {
        event.preventDefault();
        if (resetSubmitting) return;
        const email = resetEmail.trim();
        const code = resetCode.trim();
        if (!email) { setResetErrorText("请填写邮箱地址"); return; }
        if (!/^\d{6}$/.test(code)) { setResetErrorText("请输入 6 位数字验证码"); return; }
        if (resetNewPassword.length < 8) { setResetErrorText("新密码长度至少为 8 位"); return; }
        setResetErrorText("");
        setResetSubmitting(true);
        try {
            await resetPasswordWithEmail({ email, code, newPassword: resetNewPassword });
            message.success("密码已重置，请使用新密码登录");
            setResetCode("");
            setResetNewPassword("");
            setPanel("login");
            bumpTurnstileReset();
        } catch (error) {
            setResetErrorText(error instanceof Error ? error.message : "重置密码失败");
        } finally {
            setResetSubmitting(false);
        }
    };

    const handleRegisterSubmit = async (event: FormEvent) => {
        event.preventDefault();
        if (regSubmitting) return;
        const email = regEmail.trim();
        const code = regCode.trim();
        const name = regUsername.trim();
        if (!email) { setRegErrorText("请填写邮箱地址"); return; }
        if (!/^\d{6}$/.test(code)) { setRegErrorText("请输入 6 位数字验证码"); return; }
        if (!name) { setRegErrorText("请填写用户名"); return; }
        if (regPassword.length < 8) { setRegErrorText("密码长度至少为 8 位"); return; }
        setRegErrorText("");
        setRegSubmitting(true);
        try {
            const session = await registerWithEmail({ email, code, username: name, password: regPassword });
            setSession(session.token, session.user);
            message.success("注册成功，已自动登录");
            finishAndResume();
        } catch (error) {
            setRegErrorText(error instanceof Error ? error.message : "注册失败");
        } finally {
            setRegSubmitting(false);
        }
    };

    const handleLoginSubmit = async (event: FormEvent) => {
        event.preventDefault();
        if (isLoading) return;
        const trimmedUser = username.trim();
        if (!trimmedUser) {
            setErrorText(t("authModal.usernameRequired"));
            usernameInputRef.current?.focus();
            return;
        }
        if (!password) {
            setErrorText(t("authModal.passwordRequired"));
            return;
        }
        if (turnstileSiteKey && loginRequireCaptcha && !turnstileToken) {
            setTurnstileHint("请完成下方安全验证后继续");
            return;
        }
        setTurnstileHint("");
        setErrorText("");
        try {
            const signedUser = await login({ username: trimmedUser, password, ...(turnstileToken ? { turnstileToken } : {}) });
            setLoginRequireCaptcha(false);
            bumpTurnstileReset();
            if (signedUser.mustChangePassword) {
                setOldPassword(password);
                setNewPassword("");
                setConfirmPassword("");
                setPwdErrorText("");
                openForcedPasswordModal();
                return;
            }
            finishAndResume();
        } catch (error) {
            const needCaptcha = Boolean((error as { data?: { requireCaptcha?: boolean } })?.data?.requireCaptcha);
            if (needCaptcha) setLoginRequireCaptcha(true);
            bumpTurnstileReset();
            setErrorText(error instanceof Error ? error.message : t("authModal.loginFailed"));
        }
    };

    const handlePasswordSubmit = async (event: FormEvent) => {
        event.preventDefault();
        if (pwdSubmitting) return;
        if (!oldPassword) {
            setPwdErrorText(t("authModal.currentPasswordRequired"));
            return;
        }
        if (newPassword.length < 8) {
            setPwdErrorText(t("authModal.passwordMinLength"));
            return;
        }
        if (newPassword !== confirmPassword) {
            setPwdErrorText(t("authModal.passwordMismatch"));
            return;
        }
        setPwdErrorText("");
        setPwdSubmitting(true);
        try {
            await changePassword(oldPassword, newPassword);
            message.success(t("authModal.passwordChanged"));
            finishAndResume();
        } catch (error) {
            setPwdErrorText(error instanceof Error ? error.message : t("authModal.passwordChangeFailed"));
        } finally {
            setPwdSubmitting(false);
        }
    };

    const handleSwitchAccount = async () => {
        await logout();
        setOldPassword("");
        setNewPassword("");
        setConfirmPassword("");
        setPwdErrorText("");
        setErrorText("");
        useAuthModalStore.getState().openLoginModal();
    };

    const forced = mode === "change-password";

    return (
        <Modal
            open={open}
            onCancel={forced ? undefined : closeAuthModal}
            footer={null}
            title={null}
            closable={false}
            maskClosable={!forced}
            keyboard={!forced}
            centered
            destroyOnHidden
            width="min(780px, calc(100vw - 32px))"
            wrapClassName="rasgo-auth-modal"
            styles={{
                mask: {
                    backdropFilter: "blur(8px)",
                    WebkitBackdropFilter: "blur(8px)",
                    background: dark ? "rgba(0, 0, 0, 0.64)" : "rgba(0, 0, 0, 0.36)",
                },
            }}
        >
            <div className="rasgo-auth-card flex flex-col overflow-hidden rounded-[20px] bg-white dark:bg-[#18191e] sm:min-h-[408px] sm:flex-row">
                {/* 左栏：扩大画幅占比（420/780 ≈ 54%），柔和通透 Iridescence 动态背景 */}
                <IridescenceBackground
                    brightness={1.0}
                    saturation={0.9}
                    contrast={0.98}
                    tint={[0.92, 0.96, 1.05]}
                    className="relative h-20 shrink-0 overflow-hidden sm:h-auto sm:w-[420px]"
                />

                {/* 右栏：Figma / Linear 紧凑对称节奏（整个品牌标+标题+输入+按钮作为一体垂直居中） */}
                <div className="relative flex flex-1 flex-col justify-center px-5 py-6 sm:px-9 sm:py-10">
                    {!forced ? (
                        <button
                            type="button"
                            onClick={closeAuthModal}
                            aria-label={t("authModal.close")}
                            className="absolute right-4 top-4 inline-flex size-8 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent text-neutral-400 transition-colors hover:bg-black/[0.06] hover:text-neutral-900 dark:text-neutral-400 dark:hover:bg-white/[0.08] dark:hover:text-white"
                        >
                            <X className="size-[18px]" strokeWidth={1.75} />
                        </button>
                    ) : null}

                    {/* 品牌标（白底圆角矩形 + 深色 Logo，与主标题 16px 紧耦合） */}
                    <div className="inline-flex items-center gap-2.5">
                        <span
                            className="inline-flex size-[26px] shrink-0 items-center justify-center rounded-[7px] bg-white shadow-[0_1px_2px_rgba(0,0,0,0.08)] ring-1 ring-black/10 dark:bg-[#f2f2f2] dark:shadow-none dark:ring-0"
                            aria-hidden="true"
                        >
                            <span
                                className="block size-[16px] bg-[#171717]"
                                style={{
                                    mask: "url(/logo.svg?v=2) center / contain no-repeat",
                                    WebkitMask: "url(/logo.svg?v=2) center / contain no-repeat",
                                }}
                            />
                        </span>
                        <span className="translate-y-[0.5px] text-[14.5px] font-semibold leading-none tracking-[0.04em] text-neutral-950 dark:text-white">
                            Rasgo
                        </span>
                    </div>

                    {mode === "login" && panel === "login" ? (
                        <form onSubmit={handleLoginSubmit} className="mt-4">
                            <h2 className="m-0 text-[22px] font-semibold leading-[1.25] tracking-[-0.02em] text-neutral-950 dark:text-white">
                                {t("authModal.welcomeTitle")}
                            </h2>
                            {reason === "expired" ? (
                                <p className="mb-0 mt-1.5 text-[12.5px] text-amber-600 dark:text-amber-400">
                                    {t("authModal.sessionExpired")}
                                </p>
                            ) : null}

                            <div className="mt-[22px] flex flex-col gap-3">
                                <input
                                    ref={usernameInputRef}
                                    type="text"
                                    value={username}
                                    onChange={(e) => {
                                        setUsername(e.target.value);
                                        if (errorText) setErrorText("");
                                    }}
                                    placeholder={t("authModal.usernamePlaceholder")}
                                    autoComplete="username"
                                    className={FIELD_CLASS}
                                />
                                <div className="relative">
                                    <input
                                        type={showPassword ? "text" : "password"}
                                        value={password}
                                        onChange={(e) => {
                                            setPassword(e.target.value);
                                            if (errorText) setErrorText("");
                                        }}
                                        placeholder={t("authModal.passwordPlaceholder")}
                                        autoComplete="current-password"
                                        className={cn(FIELD_CLASS, "pr-10")}
                                    />
                                    <button
                                        type="button"
                                        tabIndex={-1}
                                        onClick={() => setShowPassword((v) => !v)}
                                        aria-label={showPassword ? "隐藏密码" : "显示密码"}
                                        className="absolute right-2.5 top-1/2 inline-flex size-7 -translate-y-1/2 cursor-pointer items-center justify-center rounded-md border-0 bg-transparent text-neutral-400 transition-colors hover:text-neutral-700 dark:text-neutral-500 dark:hover:text-neutral-200"
                                    >
                                        {showPassword ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                                    </button>
                                </div>
                            </div>

                            {errorText ? (
                                <p className="mb-0 mt-3 text-[12.5px] leading-5 text-red-500 dark:text-red-400">
                                    {errorText}
                                </p>
                            ) : turnstileHint ? (
                                <p className="mb-0 mt-3 text-[12.5px] leading-5 text-neutral-500 dark:text-neutral-400">
                                    {turnstileHint}
                                </p>
                            ) : null}

                            {loginRequireCaptcha ? (
                                <TurnstileWidget
                                    siteKey={turnstileSiteKey}
                                    theme={dark ? "dark" : "light"}
                                    resetKey={turnstileResetKey}
                                    onToken={setTurnstileToken}
                                />
                            ) : null}

                            <button
                                type="submit"
                                disabled={isLoading}
                                className={cn("rasgo-auth-submit", canSubmitLogin && "is-ready")}
                            >
                                {isLoading ? <LoaderCircle className="size-4 animate-spin" /> : null}
                                <span>{t("authModal.submit")}</span>
                            </button>

                            {allowPublicRegister ? (
                                <div className="mt-3 flex items-center justify-between text-[12.5px]">
                                    <button
                                        type="button"
                                        onClick={() => {
                                            setErrorText("");
                                            setResetErrorText("");
                                            setPanel("reset");
                                            bumpTurnstileReset();
                                        }}
                                        className="cursor-pointer border-0 bg-transparent p-0 text-neutral-500 transition-colors hover:text-neutral-900 dark:text-neutral-400 dark:hover:text-white"
                                    >
                                        忘记密码？
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() => {
                                            setErrorText("");
                                            setRegErrorText("");
                                            setPanel("register");
                                            bumpTurnstileReset();
                                        }}
                                        className="cursor-pointer border-0 bg-transparent p-0 text-neutral-500 transition-colors hover:text-neutral-900 dark:text-neutral-400 dark:hover:text-white"
                                    >
                                        没有账号？邮箱注册
                                    </button>
                                </div>
                            ) : null}
                        </form>
                    ) : mode === "login" && allowPublicRegister && panel === "register" ? (
                        <form onSubmit={handleRegisterSubmit} className="mt-4">
                            <h2 className="m-0 text-[21px] font-semibold leading-[1.25] tracking-[-0.02em] text-neutral-950 dark:text-white">
                                创建账号
                            </h2>

                            <div className="mt-5 flex flex-col gap-2.5">
                                <input
                                    type="email"
                                    value={regEmail}
                                    onChange={(e) => {
                                        setRegEmail(e.target.value);
                                        if (regErrorText) setRegErrorText("");
                                    }}
                                    placeholder="邮箱地址"
                                    autoComplete="email"
                                    className={cn(FIELD_CLASS, "h-[40px]")}
                                />
                                <div className="flex gap-2">
                                    <input
                                        type="text"
                                        inputMode="numeric"
                                        maxLength={6}
                                        value={regCode}
                                        onChange={(e) => {
                                            setRegCode(e.target.value.replace(/\D/g, "").slice(0, 6));
                                            if (regErrorText) setRegErrorText("");
                                        }}
                                        placeholder="6 位验证码"
                                        autoComplete="one-time-code"
                                        className={cn(FIELD_CLASS, "h-[40px] flex-1")}
                                    />
                                    <button
                                        type="button"
                                        disabled={regSending || regCooldown > 0}
                                        onClick={() => void handleSendRegisterCode()}
                                        className="h-[40px] shrink-0 cursor-pointer rounded-[10px] border border-black/10 bg-white px-3 text-[12.5px] font-medium text-neutral-800 transition-colors hover:bg-neutral-50 disabled:cursor-not-allowed disabled:opacity-55 dark:border-white/15 dark:bg-[#22242c] dark:text-neutral-200 dark:hover:bg-[#292c36]"
                                    >
                                        {regSending ? "发送中..." : regCooldown > 0 ? `${regCooldown}s` : "发送验证码"}
                                    </button>
                                </div>
                                <input
                                    type="text"
                                    value={regUsername}
                                    onChange={(e) => {
                                        setRegUsername(e.target.value);
                                        if (regErrorText) setRegErrorText("");
                                    }}
                                    placeholder="用户名"
                                    autoComplete="username"
                                    className={cn(FIELD_CLASS, "h-[40px]")}
                                />
                                <div className="relative">
                                    <input
                                        type={regShowPassword ? "text" : "password"}
                                        value={regPassword}
                                        onChange={(e) => {
                                            setRegPassword(e.target.value);
                                            if (regErrorText) setRegErrorText("");
                                        }}
                                        placeholder="设置密码（至少 8 位）"
                                        autoComplete="new-password"
                                        className={cn(FIELD_CLASS, "h-[40px] pr-10")}
                                    />
                                    <button
                                        type="button"
                                        tabIndex={-1}
                                        onClick={() => setRegShowPassword((v) => !v)}
                                        aria-label={regShowPassword ? "隐藏密码" : "显示密码"}
                                        className="absolute right-2.5 top-1/2 inline-flex size-7 -translate-y-1/2 cursor-pointer items-center justify-center rounded-md border-0 bg-transparent text-neutral-400 transition-colors hover:text-neutral-700 dark:text-neutral-500 dark:hover:text-neutral-200"
                                    >
                                        {regShowPassword ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                                    </button>
                                </div>
                            </div>

                            {regErrorText ? (
                                <p className="mb-0 mt-2.5 text-[12.5px] leading-5 text-red-500 dark:text-red-400">
                                    {regErrorText}
                                </p>
                            ) : turnstileHint ? (
                                <p className="mb-0 mt-2.5 text-[12.5px] leading-5 text-neutral-500 dark:text-neutral-400">
                                    {turnstileHint}
                                </p>
                            ) : null}

                            <TurnstileWidget
                                siteKey={turnstileSiteKey}
                                theme={dark ? "dark" : "light"}
                                resetKey={turnstileResetKey}
                                onToken={setTurnstileToken}
                            />

                            <button
                                type="submit"
                                disabled={regSubmitting}
                                className={cn("rasgo-auth-submit rasgo-auth-submit-compact", canSubmitRegister && "is-ready")}
                            >
                                {regSubmitting ? <LoaderCircle className="size-4 animate-spin" /> : null}
                                <span>注册并登录</span>
                            </button>

                            <button
                                type="button"
                                onClick={() => {
                                    setRegErrorText("");
                                    setPanel("login");
                                    bumpTurnstileReset();
                                }}
                                className="rasgo-auth-switch"
                            >
                                已有账号？返回登录
                            </button>
                        </form>
                    ) : mode === "login" && allowPublicRegister && panel === "reset" ? (
                        <form onSubmit={handleResetSubmit} className="mt-4">
                            <h2 className="m-0 text-[21px] font-semibold leading-[1.25] tracking-[-0.02em] text-neutral-950 dark:text-white">
                                重置密码
                            </h2>

                            <div className="mt-5 flex flex-col gap-2.5">
                                <input
                                    type="email"
                                    value={resetEmail}
                                    onChange={(e) => {
                                        setResetEmail(e.target.value);
                                        if (resetErrorText) setResetErrorText("");
                                    }}
                                    placeholder="注册邮箱"
                                    autoComplete="email"
                                    className={cn(FIELD_CLASS, "h-[40px]")}
                                />
                                <div className="flex gap-2">
                                    <input
                                        type="text"
                                        inputMode="numeric"
                                        maxLength={6}
                                        value={resetCode}
                                        onChange={(e) => {
                                            setResetCode(e.target.value.replace(/\D/g, "").slice(0, 6));
                                            if (resetErrorText) setResetErrorText("");
                                        }}
                                        placeholder="6 位验证码"
                                        autoComplete="one-time-code"
                                        className={cn(FIELD_CLASS, "h-[40px] flex-1")}
                                    />
                                    <button
                                        type="button"
                                        disabled={resetSending || resetCooldown > 0}
                                        onClick={() => void handleSendResetCode()}
                                        className="h-[40px] shrink-0 cursor-pointer rounded-[10px] border border-black/10 bg-white px-3 text-[12.5px] font-medium text-neutral-800 transition-colors hover:bg-neutral-50 disabled:cursor-not-allowed disabled:opacity-55 dark:border-white/15 dark:bg-[#22242c] dark:text-neutral-200 dark:hover:bg-[#292c36]"
                                    >
                                        {resetSending ? "发送中..." : resetCooldown > 0 ? `${resetCooldown}s` : "发送验证码"}
                                    </button>
                                </div>
                                <div className="relative">
                                    <input
                                        type={resetShowPassword ? "text" : "password"}
                                        value={resetNewPassword}
                                        onChange={(e) => {
                                            setResetNewPassword(e.target.value);
                                            if (resetErrorText) setResetErrorText("");
                                        }}
                                        placeholder="新密码（至少 8 位）"
                                        autoComplete="new-password"
                                        className={cn(FIELD_CLASS, "h-[40px] pr-10")}
                                    />
                                    <button
                                        type="button"
                                        tabIndex={-1}
                                        onClick={() => setResetShowPassword((v) => !v)}
                                        aria-label={resetShowPassword ? "隐藏密码" : "显示密码"}
                                        className="absolute right-2.5 top-1/2 inline-flex size-7 -translate-y-1/2 cursor-pointer items-center justify-center rounded-md border-0 bg-transparent text-neutral-400 transition-colors hover:text-neutral-700 dark:text-neutral-500 dark:hover:text-neutral-200"
                                    >
                                        {resetShowPassword ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                                    </button>
                                </div>
                            </div>

                            {resetErrorText ? (
                                <p className="mb-0 mt-2.5 text-[12.5px] leading-5 text-red-500 dark:text-red-400">
                                    {resetErrorText}
                                </p>
                            ) : turnstileHint ? (
                                <p className="mb-0 mt-2.5 text-[12.5px] leading-5 text-neutral-500 dark:text-neutral-400">
                                    {turnstileHint}
                                </p>
                            ) : null}

                            <TurnstileWidget
                                siteKey={turnstileSiteKey}
                                theme={dark ? "dark" : "light"}
                                resetKey={turnstileResetKey}
                                onToken={setTurnstileToken}
                            />

                            <button
                                type="submit"
                                disabled={resetSubmitting}
                                className={cn("rasgo-auth-submit rasgo-auth-submit-compact", canSubmitReset && "is-ready")}
                            >
                                {resetSubmitting ? <LoaderCircle className="size-4 animate-spin" /> : null}
                                <span>确认重置密码</span>
                            </button>

                            <button
                                type="button"
                                onClick={() => {
                                    setResetErrorText("");
                                    setPanel("login");
                                    bumpTurnstileReset();
                                }}
                                className="rasgo-auth-switch"
                            >
                                返回登录
                            </button>
                        </form>
                    ) : (
                        <form onSubmit={handlePasswordSubmit} className="mt-4">
                            <h2 className="m-0 text-[21px] font-semibold leading-[1.25] tracking-[-0.02em] text-neutral-950 dark:text-white">
                                {t("authModal.changePasswordTitle")}
                            </h2>

                            <div className="mt-5 flex flex-col gap-2.5">
                                <input
                                    type="password"
                                    value={oldPassword}
                                    onChange={(e) => {
                                        setOldPassword(e.target.value);
                                        if (pwdErrorText) setPwdErrorText("");
                                    }}
                                    placeholder={t("authModal.currentPassword")}
                                    autoComplete="current-password"
                                    className={cn(FIELD_CLASS, "h-[40px]")}
                                />
                                <div className="relative">
                                    <input
                                        ref={newPasswordInputRef}
                                        type={showNewPassword ? "text" : "password"}
                                        value={newPassword}
                                        onChange={(e) => {
                                            setNewPassword(e.target.value);
                                            if (pwdErrorText) setPwdErrorText("");
                                        }}
                                        placeholder={t("authModal.newPasswordPlaceholder")}
                                        autoComplete="new-password"
                                        className={cn(FIELD_CLASS, "h-[40px] pr-10")}
                                    />
                                    <button
                                        type="button"
                                        tabIndex={-1}
                                        onClick={() => setShowNewPassword((v) => !v)}
                                        aria-label={showNewPassword ? "隐藏密码" : "显示密码"}
                                        className="absolute right-2.5 top-1/2 inline-flex size-7 -translate-y-1/2 cursor-pointer items-center justify-center rounded-md border-0 bg-transparent text-neutral-400 transition-colors hover:text-neutral-700 dark:text-neutral-500 dark:hover:text-neutral-200"
                                    >
                                        {showNewPassword ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                                    </button>
                                </div>
                                <input
                                    type={showNewPassword ? "text" : "password"}
                                    value={confirmPassword}
                                    onChange={(e) => {
                                        setConfirmPassword(e.target.value);
                                        if (pwdErrorText) setPwdErrorText("");
                                    }}
                                    placeholder={t("authModal.confirmPassword")}
                                    autoComplete="new-password"
                                    className={cn(FIELD_CLASS, "h-[40px]")}
                                />
                            </div>

                            {pwdErrorText ? (
                                <p className="mb-0 mt-2.5 text-[12.5px] leading-5 text-red-500 dark:text-red-400">
                                    {pwdErrorText}
                                </p>
                            ) : null}

                            <button
                                type="submit"
                                disabled={pwdSubmitting}
                                className={cn("rasgo-auth-submit rasgo-auth-submit-compact", canSubmitPwd && "is-ready")}
                            >
                                {pwdSubmitting ? <LoaderCircle className="size-4 animate-spin" /> : null}
                                <span>{t("authModal.confirmChangePassword")}</span>
                            </button>

                            <button
                                type="button"
                                onClick={() => void handleSwitchAccount()}
                                className="rasgo-auth-switch"
                            >
                                {t("authModal.switchAccount")}
                            </button>
                        </form>
                    )}
                </div>
            </div>
        </Modal>
    );
}
