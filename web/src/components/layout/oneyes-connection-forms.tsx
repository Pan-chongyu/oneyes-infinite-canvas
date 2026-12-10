import { Alert, Button, Form, Input } from "antd";
import { ArrowRight } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { configureManual, type Platform } from "@/services/api/oneyes-account";
import { COMPOSITE_CHANNEL_ID, GEMINI_CHANNEL_ID, GROK_VIDEO_CHANNEL_ID, useConfigStore } from "@/stores/use-config-store";
import { useOneYesAccountStore } from "@/stores/use-oneyes-account-store";
import { AUDIO_CHANNEL_ID } from "@/lib/oneyes-audio";

export function OneYesLoginForm() {
    const { t } = useTranslation();
    const state = useOneYesAccountStore();
    const [form] = Form.useForm();
    return <Form form={form} layout="vertical" requiredMark={false} onFinish={async values => {
        await state.connect(state.requires_2fa ? "login_2fa" : "login", values);
        form.resetFields(["password", "code"]);
    }}>
        {state.requires_2fa ? <Form.Item name="code" label={t("config.account.code")} rules={[{ required: true }]}><Input autoComplete="one-time-code" inputMode="numeric" autoFocus disabled={state.busy} /></Form.Item> : <>
            <Form.Item name="email" label={t("config.account.email")} rules={[{ required: true, type: "email" }]}><Input autoComplete="username" autoFocus disabled={state.busy} /></Form.Item>
            <Form.Item name="password" label={t("config.account.password")} rules={[{ required: true }]}><Input.Password autoComplete="current-password" disabled={state.busy} /></Form.Item>
        </>}
        {state.error && <Alert className="mb-4" type="error" showIcon title={state.error} />}
        <Button type="primary" htmlType="submit" block loading={state.busy} icon={<ArrowRight className="size-4" />}>{t(state.requires_2fa ? "config.account.verify" : "config.account.login")}</Button>
        {state.requires_2fa && <Button block type="text" disabled={state.busy} onClick={() => { useOneYesAccountStore.setState({ requires_2fa: false, error: "" }); form.resetFields(); }}>{t("config.account.backToLogin")}</Button>}
        <div className="mt-4 flex justify-between text-xs"><a href="https://api.oneyes.ai/register" target="_blank" rel="noreferrer">{t("config.account.register")}</a><a href="https://api.oneyes.ai/forgot-password" target="_blank" rel="noreferrer">{t("config.account.forgot")}</a></div>
    </Form>;
}

export function OneYesManualForm({ onSaved, onBusyChange, audioOnly, disabled }: { onSaved: () => void; onBusyChange: (busy: boolean) => void; audioOnly?: boolean; disabled?: boolean }) {
    const { t } = useTranslation();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const channels = useConfigStore.getState().config.channels;
    const grokChannel = channels.find(channel => channel.id === GROK_VIDEO_CHANNEL_ID);
    return <Form layout="vertical" requiredMark={false} disabled={disabled} initialValues={{
        openai: channels[0].apiKey,
        deepseek: channels.find(channel => channel.id === "oneyes-deepseek")?.apiKey || "",
        typesafe: channels.find(channel => channel.id === "oneyes-typesafe")?.apiKey || "",
        gemini: channels.find(channel => channel.id === GEMINI_CHANNEL_ID)?.apiKey || "",
        grok: grokChannel?.oneYes?.platform === "minimax" ? "" : grokChannel?.apiKey || "",
        audio: channels.find(channel => channel.id === AUDIO_CHANNEL_ID)?.apiKey || "",
        composite: channels.find(channel => channel.id === COMPOSITE_CHANNEL_ID)?.apiKey || "",
    }} onFinish={async (values: Record<Platform, string>) => {
        if (audioOnly ? !values.audio?.trim() : !Object.values(values).some(value => value?.trim())) { setError(t(audioOnly ? "oneyesAudio.keyHint" : "config.onboarding.needKey")); return; }
        setBusy(true); onBusyChange(true); setError("");
        try {
            useConfigStore.getState().replaceConfig(await configureManual(useConfigStore.getState().config, audioOnly ? { audio: values.audio } : values));
            await useOneYesAccountStore.getState().diagnose();
            onSaved();
        } catch (error) { setError(error instanceof Error ? error.message : String(error)); }
        finally { setBusy(false); onBusyChange(false); }
    }}>
        <p className="mb-4 text-xs leading-relaxed text-muted-foreground">{t(audioOnly ? "oneyesAudio.keyHint" : "config.account.manualHint")}</p>
        {!audioOnly && <>
            <Form.Item name="openai" label="OpenAI · SVIP / VIP"><Input.Password disabled={busy} autoComplete="off" placeholder="sk-..." /></Form.Item>
            <Form.Item name="deepseek" label="DeepSeek · DeepSeek"><Input.Password disabled={busy} autoComplete="off" placeholder="sk-..." /></Form.Item>
            <Form.Item name="grok" label="Grok · Video"><Input.Password disabled={busy} autoComplete="off" placeholder="sk-..." /></Form.Item>
            <Form.Item name="typesafe" label="TypeSafe / Jev · JEV"><Input.Password disabled={busy} autoComplete="off" placeholder="JEV 分组的 Key" /></Form.Item>
            <Form.Item name="gemini" label="Gemini"><Input.Password disabled={busy} autoComplete="off" placeholder="sk-..." /></Form.Item>
            <Form.Item name="composite" label="「复合模型」分组 API Key"><Input.Password disabled={busy} autoComplete="off" placeholder="sk-..." /></Form.Item>
        </>}
        <Form.Item name="audio" label={t("oneyesAudio.keyLabel")}><Input.Password disabled={busy || disabled} autoComplete="off" placeholder="sk-..." /></Form.Item>
        {error && <Alert className="mb-4" type="error" showIcon title={error} />}
        <Button htmlType="submit" type="primary" block loading={busy} disabled={disabled}>{t("config.account.saveManual")}</Button>
    </Form>;
}
