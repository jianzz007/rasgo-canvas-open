import { App, Button, Form, Input, Modal } from "antd";
import { useState } from "react";

import { useUserStore } from "@/stores/use-user-store";

/**
 * 「修改密码」弹窗。抽出来是因为账号入口有两个：AppTopNav / CanvasTopBar 走 AccountMenu，
 * 而首页 Dashboard 是全屏自有布局（不渲染 AppTopNav），只能在自己的用户下拉里再挂一份。
 */
export function ChangePasswordModal({ open, onClose }: { open: boolean; onClose: () => void }) {
    const { message } = App.useApp();
    const changePassword = useUserStore((state) => state.changePassword);
    const [form] = Form.useForm<{ oldPassword: string; newPassword: string; confirmPassword: string }>();
    const [submitting, setSubmitting] = useState(false);

    const submit = async (values: { oldPassword: string; newPassword: string; confirmPassword: string }) => {
        if (values.newPassword !== values.confirmPassword) {
            message.error("两次输入的新密码不一致");
            return;
        }
        setSubmitting(true);
        try {
            await changePassword(values.oldPassword, values.newPassword);
            message.success("密码已修改");
            onClose();
            form.resetFields();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "修改失败");
        } finally {
            setSubmitting(false);
        }
    };

    return (
        <Modal
            title="修改密码"
            open={open}
            onCancel={() => {
                onClose();
                form.resetFields();
            }}
            footer={null}
            centered
            destroyOnHidden
        >
            <Form form={form} layout="vertical" requiredMark={false} onFinish={submit} className="pt-2">
                <Form.Item name="oldPassword" label="当前密码" rules={[{ required: true, message: "请输入当前密码" }]}>
                    <Input.Password autoComplete="current-password" autoFocus />
                </Form.Item>
                <Form.Item name="newPassword" label="新密码" rules={[{ required: true, message: "请输入新密码" }, { min: 8, message: "密码至少 8 位" }]}>
                    <Input.Password autoComplete="new-password" />
                </Form.Item>
                <Form.Item name="confirmPassword" label="确认新密码" rules={[{ required: true, message: "请再次输入新密码" }]}>
                    <Input.Password autoComplete="new-password" />
                </Form.Item>
                <Button block type="primary" htmlType="submit" loading={submitting}>
                    确认修改
                </Button>
            </Form>
        </Modal>
    );
}
