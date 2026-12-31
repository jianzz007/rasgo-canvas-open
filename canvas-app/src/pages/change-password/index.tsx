import { LockOutlined } from "@ant-design/icons";
import { App, Button, Form, Input } from "antd";
import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";

import { useAuthModalStore } from "@/stores/use-auth-modal-store";
import { useUserStore } from "@/stores/use-user-store";

type ChangePasswordValues = {
    oldPassword: string;
    newPassword: string;
    confirmPassword: string;
};

/**
 * 改密页，两种进入方式：
 * - mustChangePassword=true（bootstrap 默认口令 / 被管理员重置）→ 强制改密，不给跳过入口；
 * - 用户主动从账号菜单点「修改密码」→ 可以返回。
 */
export default function ChangePasswordPage() {
    const { message } = App.useApp();
    const navigate = useNavigate();
    const user = useUserStore((state) => state.user);
    const isReady = useUserStore((state) => state.isReady);
    const changePassword = useUserStore((state) => state.changePassword);
    const [submitting, setSubmitting] = useState(false);
    const forced = Boolean(user?.mustChangePassword);

    useEffect(() => {
        if (!isReady || user) return;
        useAuthModalStore.getState().openLoginModal();
        navigate("/", { replace: true });
    }, [isReady, navigate, user]);

    if (isReady && !user) return null;

    const submit = async (values: ChangePasswordValues) => {
        if (values.newPassword !== values.confirmPassword) {
            message.error("两次输入的新密码不一致");
            return;
        }
        setSubmitting(true);
        try {
            await changePassword(values.oldPassword, values.newPassword);
            message.success("密码已修改");
            navigate("/", { replace: true });
        } catch (error) {
            message.error(error instanceof Error ? error.message : "修改失败");
        } finally {
            setSubmitting(false);
        }
    };

    return (
        <main className="flex h-full min-h-screen items-center justify-center overflow-y-auto bg-background px-6 py-10">
            <section className="w-full max-w-[420px]">
                <div className="mb-7 text-center">
                    <h1 className="text-2xl font-semibold text-neutral-950 dark:text-neutral-100">{forced ? "请先修改密码" : "修改密码"}</h1>
                    <p className="mt-3 text-sm leading-6 text-neutral-500 dark:text-neutral-400">
                        {forced ? "当前账号仍在使用初始密码（公开可见），修改后才能继续使用。" : "修改后，本账号在其它设备上的登录会被登出。"}
                    </p>
                </div>
                <Form<ChangePasswordValues> layout="vertical" size="large" requiredMark={false} onFinish={submit}>
                    <Form.Item name="oldPassword" label="当前密码" rules={[{ required: true, message: "请输入当前密码" }]}>
                        <Input.Password prefix={<LockOutlined />} autoComplete="current-password" autoFocus />
                    </Form.Item>
                    <Form.Item name="newPassword" label="新密码" rules={[{ required: true, message: "请输入新密码" }, { min: 8, message: "密码至少 8 位" }]}>
                        <Input.Password prefix={<LockOutlined />} autoComplete="new-password" />
                    </Form.Item>
                    <Form.Item name="confirmPassword" label="确认新密码" rules={[{ required: true, message: "请再次输入新密码" }]}>
                        <Input.Password prefix={<LockOutlined />} autoComplete="new-password" />
                    </Form.Item>
                    <Button block type="primary" htmlType="submit" loading={submitting}>
                        确认修改
                    </Button>
                    {forced ? null : (
                        <Button block type="text" className="mt-2" onClick={() => navigate(-1)}>
                            返回
                        </Button>
                    )}
                </Form>
            </section>
        </main>
    );
}
