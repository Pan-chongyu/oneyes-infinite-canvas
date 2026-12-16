import { App, Button, Dropdown, Form, Input, Modal, Progress, Radio, Select, Switch, Tabs } from "antd";
import type { TFunction } from "i18next";
import { Cloud, Download, MoreHorizontal, RefreshCw, Upload, Wifi } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { ModelPicker } from "@/components/model-picker";
import { ConfigVideoDefaults } from './config-video-defaults';
import styles from './config-preferences.module.css';
import { ConfigLocalProxy } from "@/components/layout/config-local-proxy";
import { ConfigPromptSources } from "@/components/layout/config-prompt-sources";
import { ConfigLocalStorage } from "@/components/layout/config-local-storage";
import { OneYesAccountPanel } from "./oneyes-account-panel";
import { useOneYesAccountStore } from "@/stores/use-oneyes-account-store";
import type { AppLocale } from "@/i18n";
import { exportAppConfig, importAppConfig } from "@/services/config-file";
import { syncAppDataToWebdav, type AppSyncDomainKey, type AppSyncProgressEvent } from "@/services/app-sync";
import { testWebdavConnection, WEBDAV_MANIFEST_FILE_NAME } from "@/services/webdav-sync";
import { audioFormatOptions, audioVoiceOptions, normalizeAudioFormatValue, normalizeAudioSpeedValue, normalizeAudioVoiceValue } from "@/lib/audio-generation";
import { defaultGenerationAudioModel, isGenerationAudioAvailable } from "@/lib/canvas/node-generation-config";
import { audioLanguage, audioLanguages, audioOperation, speechFormat, speechFormats, speechVoice, speechVoiceOptions, STT_SELECTION, transcriptionFormat, transcriptionFormats } from "@/lib/oneyes-audio";
import { useModelCatalogStore } from "@/stores/use-model-catalog-store";
import { selectImageSize, inferMediaRatio, inferMediaScale, mediaScaleOptions } from "@/lib/media-size";
import { useConfigStore, type ConfigTabKey, type ModelCapability } from "@/stores/use-config-store";

type SettingsTabKey = Exclude<ConfigTabKey, "channels">;

type ModelGroup = {
    capability: ModelCapability;
    modelKey: "imageModel" | "videoModel" | "textModel" | "audioModel";
    labelKey: string;
};

type WebdavDomainProgress = {
    stage: string;
    current?: number;
    total?: number;
    status?: "active" | "success" | "exception";
};

const modelGroups: ModelGroup[] = [
    { capability: "image", modelKey: "imageModel", labelKey: "config.preferences.defaultImageModel" },
    { capability: "video", modelKey: "videoModel", labelKey: "config.preferences.defaultVideoModel" },
    { capability: "text", modelKey: "textModel", labelKey: "config.preferences.defaultTextModel" },
    { capability: "audio", modelKey: "audioModel", labelKey: "config.preferences.defaultAudioModel" },
];

const webdavDomainKeys: AppSyncDomainKey[] = ["canvas", "assets", "image-workbench", "video-workbench"];
function createWebdavDomainProgress(): Record<AppSyncDomainKey, WebdavDomainProgress> {
    return webdavDomainKeys.reduce(
        (progress, key) => ({
            ...progress,
            [key]: { stage: "等待同步" },
        }),
        {} as Record<AppSyncDomainKey, WebdavDomainProgress>,
    );
}

export function AppConfigPanel({ initialTab = "preferences" }: { initialTab?: SettingsTabKey }) {
    const { message } = App.useApp();
    const { i18n, t } = useTranslation();
    const configInputRef = useRef<HTMLInputElement>(null);
    const [activeTab, setActiveTab] = useState<SettingsTabKey>(initialTab);
    const [confirmStreaming, setConfirmStreaming] = useState(false);
    const [testingWebdav, setTestingWebdav] = useState(false);
    const [syncingWebdav, setSyncingWebdav] = useState(false);
    const [webdavSyncStatus, setWebdavSyncStatus] = useState("");
    const [webdavDomainProgress, setWebdavDomainProgress] = useState(createWebdavDomainProgress);
    const config = useConfigStore((state) => state.config);
    useModelCatalogStore(state => state.discoveryVersion);
    const audioModel = defaultGenerationAudioModel(config);
    const audioMode = audioOperation(audioModel);
    const canTranscribe = isGenerationAudioAvailable(config, STT_SELECTION);
    const openConfigDialog = useConfigStore(state => state.openConfigDialog);
    const accountBusy = useOneYesAccountStore(state => state.busy);
    const webdav = useConfigStore((state) => state.webdav);
    const updateConfig = useConfigStore((state) => state.updateConfig);
    const updateWebdavConfig = useConfigStore((state) => state.updateWebdavConfig);
    const webdavReady = Boolean(webdav.url.trim());
    const locale = i18n.resolvedLanguage as AppLocale;
    const imageResolutionOptions = mediaScaleOptions.map((value) => ({ value, label: value === "auto" ? t("settingsPanels.common.auto") : value.toUpperCase() }));
    useEffect(() => setActiveTab(initialTab), [initialTab]);

    const loadConfigFile = async (file: File) => {
        try {
            await importAppConfig(file);
            useOneYesAccountStore.setState({ report: [] });
            message.success(t("config.imported"));
        } catch (error) {
            message.error(error instanceof Error ? error.message : t("config.importFailed"));
        } finally {
            if (configInputRef.current) configInputRef.current.value = "";
        }
    };

    const testWebdav = async () => {
        if (!webdavReady) {
            message.error(t("config.webdav.missingUrl"));
            return;
        }
        setTestingWebdav(true);
        try {
            await testWebdavConnection(webdav);
            message.success(t("config.webdav.available"));
        } catch (error) {
            message.error(error instanceof Error ? error.message : t("config.webdav.testFailed"));
        } finally {
            setTestingWebdav(false);
        }
    };

    const updateWebdavProgress = (event: AppSyncProgressEvent) => {
        if (!event.domain) { setWebdavSyncStatus(event.stage); return; }
        setWebdavDomainProgress((current) => ({
            ...current,
            [event.domain as AppSyncDomainKey]: {
                stage: event.stage,
                current: event.current,
                total: event.total,
                status: event.status,
            },
        }));
    };

    const syncWebdav = async () => {
        if (!webdavReady) {
            message.error(t("config.webdav.missingUrl"));
            return;
        }
        setSyncingWebdav(true);
        setWebdavDomainProgress(createWebdavDomainProgress());
        setWebdavSyncStatus(t("config.webdav.preparing"));
        try {
            const result = await syncAppDataToWebdav(webdav, updateWebdavProgress);
            updateWebdavConfig("lastSyncedAt", result.syncedAt);
            message.success(t("config.webdav.completed", { projects: result.projects, assets: result.assets, records: result.imageLogs + result.videoLogs, files: result.uploadedFiles, bytes: formatBytes(result.uploadedBytes) }));
        } catch (error) {
            setWebdavSyncStatus(error instanceof Error ? error.message : t("config.webdav.failed"));
            message.error(error instanceof Error ? error.message : t("config.webdav.failed"));
        } finally {
            setSyncingWebdav(false);
        }
    };

    return (
        <>
            <input ref={configInputRef} type="file" accept="application/json,.json" className="hidden" onChange={(event) => event.target.files?.[0] && void loadConfigFile(event.target.files[0])} />
            <Tabs
                tabBarExtraContent={<Dropdown trigger={["click"]} menu={{ items: [
                    { key: "security", label: <span className="block max-w-64 whitespace-normal text-xs">{t("config.fileSecurity")}</span>, disabled: true },
                    { key: "import", icon: <Upload className="size-3.5" />, label: t("config.import"), disabled: accountBusy, onClick: () => configInputRef.current?.click() },
                    { key: "export", icon: <Download className="size-3.5" />, label: t("config.export"), onClick: exportAppConfig },
                ] }}><Button type="text" icon={<MoreHorizontal className="size-4" />} aria-label={t("config.onboarding.more")} /></Dropdown>}
                activeKey={activeTab}
                onChange={(key) => setActiveTab(key as SettingsTabKey)}
                items={[
                    {
                        key: "preferences",
                        label: t("config.tabs.preferences"),
                        children: (
                            <Form layout="vertical" requiredMark={false} className={styles.preferences} data-testid="config-preferences">
                                <section className={styles.section} aria-labelledby="default-models-heading">
                                    <header>
                                        <h2 id="default-models-heading">{t("config.preferences.defaultModels")}</h2>
                                        <p>{t("config.preferences.defaultModelsDescription")}</p>
                                    </header>
                                    <div className={styles.fields} data-default-models>
                                    {modelGroups.map((group) => (
                                        <Form.Item key={group.modelKey} label={t(group.labelKey)} className="mb-0">
                                            <ModelPicker config={config} value={group.capability === "audio" ? audioModel : config[group.modelKey]}
                                                onChange={(model) => updateConfig(group.modelKey, model)} capability={group.capability}
                                                excludeTranscription={group.capability === "audio" && audioMode !== "transcription"}
                                                disabled={group.capability === "audio" && !audioModel} fullWidth />
                                        </Form.Item>
                                    ))}
                                    </div>
                                </section>
                                <ConfigVideoDefaults />
                                <section className={styles.section} aria-labelledby="generation-heading">
                                    <header>
                                        <h2 id="generation-heading">{t("config.preferences.generation")}</h2>
                                        <p>{t("config.preferences.generationDescription")}</p>
                                    </header>
                                    <div className={styles.content}>
                                    <div className={styles.switchRow}>
                                        <div>
                                            <label htmlFor="async-image-generation" className="text-sm">{t("config.preferences.asyncImageGeneration")}</label>
                                            <p id="async-image-generation-help">{t(config.asyncImageGeneration ? "config.preferences.asyncImageGenerationDescription" : "config.preferences.streamingImageGenerationDescription")}</p>
                                        </div>
                                        <Switch id="async-image-generation" aria-describedby="async-image-generation-help" checked={config.asyncImageGeneration} onChange={checked => checked ? updateConfig("asyncImageGeneration", true) : setConfirmStreaming(true)} />
                                    </div>
                                    <div className={styles.fields}>
                                    <Form.Item label={t("config.preferences.canvasImageCount")} extra={t("config.preferences.canvasImageCountDescription")} className="mb-4">
                                        <Input
                                            type="number"
                                            min={1}
                                            max={15}
                                            value={config.canvasImageCount}
                                            onChange={(event) => updateConfig("canvasImageCount", event.target.value)}
                                            onBlur={(event) => updateConfig("canvasImageCount", normalizeImageCount(event.target.value))}
                                        />
                                    </Form.Item>
                                    <Form.Item label={t("config.preferences.imageResolution")} className="mb-4">
                                        <Select value={inferMediaScale(config.size)} options={imageResolutionOptions} onChange={(scale) => updateConfig("size", selectImageSize(scale, inferMediaRatio(config.size)))} />
                                    </Form.Item>
                                    </div>
                                    </div>
                                </section>
                                <section className={styles.section} aria-labelledby="canvas-behavior-heading">
                                    <header>
                                        <h2 id="canvas-behavior-heading">{t("config.preferences.canvasBehavior")}</h2>
                                        <p>{t("config.preferences.canvasBehaviorDescription")}</p>
                                    </header>
                                    <div className={styles.content}>
                                        <Form.Item label={t("config.preferences.regenerateBehavior")}>
                                            <Radio.Group value={config.nodeRegenerateBehavior} onChange={(event) => updateConfig("nodeRegenerateBehavior", event.target.value)} className={styles.radioChoices}>
                                                <Radio value="overwrite">
                                                    <span className="block text-sm font-medium">{t("config.preferences.regenerateBehaviorOverwrite")}</span>
                                                    <span className="mt-1 block text-xs leading-5 text-muted-foreground">{t("config.preferences.regenerateBehaviorOverwriteDescription")}</span>
                                                </Radio>
                                                <Radio value="new-node">
                                                    <span className="block text-sm font-medium">{t("config.preferences.regenerateBehaviorNewNode")}</span>
                                                    <span className="mt-1 block text-xs leading-5 text-muted-foreground">{t("config.preferences.regenerateBehaviorNewNodeDescription")}</span>
                                                </Radio>
                                            </Radio.Group>
                                        </Form.Item>
                                        <div className="mt-5">
                                            <div className={styles.switchRow}>
                                                <label htmlFor="auto-focus-on-select">{t("config.preferences.autoFocusOnSelect")}</label>
                                                <Switch id="auto-focus-on-select" checked={config.autoFocusOnSelect} onChange={(checked) => updateConfig("autoFocusOnSelect", checked)} />
                                            </div>
                                            <div className={styles.switchRow}>
                                                <div>
                                                    <label htmlFor="auto-refresh-mention-images">{t("config.preferences.autoRefreshMentionImages")}</label>
                                                    <p id="auto-refresh-mention-images-help">{t("config.preferences.autoRefreshMentionImagesDescription")}</p>
                                                </div>
                                                <Switch id="auto-refresh-mention-images" aria-describedby="auto-refresh-mention-images-help" checked={config.autoRefreshMentionImages} onChange={(checked) => updateConfig("autoRefreshMentionImages", checked)} />
                                            </div>
                                        </div>
                                    </div>
                                </section>
                                <section className={styles.section} aria-labelledby="audio-defaults-heading">
                                    <header>
                                        <h2 id="audio-defaults-heading">{t("config.preferences.audioDefaults")}</h2>
                                        <p>{t(audioModel ? "config.preferences.audioModelDefaultsDescription" : "oneyesAudio.keyHint")}</p>
                                    </header>
                                    <div className="min-w-0 space-y-4">
                                        {!audioModel && <Button onClick={() => openConfigDialog(false, "channels")}>{t("oneyesAudio.configure")}</Button>}
                                        {audioModel && !audioMode && <>
                                            <div className="grid gap-4 sm:grid-cols-3">
                                                <Form.Item label={t("config.preferences.audioVoice")} className="mb-4">
                                                    <Select value={normalizeAudioVoiceValue(config.audioVoice)} options={audioVoiceOptions} onChange={(value) => updateConfig("audioVoice", value)} />
                                                </Form.Item>
                                                <Form.Item label={t("config.preferences.audioFormat")} className="mb-4">
                                                    <Select value={normalizeAudioFormatValue(config.audioFormat)} options={audioFormatOptions} onChange={(value) => updateConfig("audioFormat", value)} />
                                                </Form.Item>
                                                <Form.Item label={t("config.preferences.audioSpeed")} className="mb-4">
                                                    <Input
                                                        type="number"
                                                        min={0.25}
                                                        max={4}
                                                        step={0.05}
                                                        value={config.audioSpeed}
                                                        onChange={(event) => updateConfig("audioSpeed", event.target.value)}
                                                        onBlur={(event) => updateConfig("audioSpeed", normalizeAudioSpeedValue(event.target.value))}
                                                    />
                                                </Form.Item>
                                            </div>
                                            <Form.Item label={t("config.preferences.audioInstructions")}>
                                                <Input.TextArea rows={2} value={config.audioInstructions} placeholder={t("config.preferences.audioInstructionsPlaceholder")} onChange={(event) => updateConfig("audioInstructions", event.target.value)} />
                                            </Form.Item>
                                        </>}
                                        {(audioMode === "speech" || canTranscribe) && <div className={audioMode === "speech" ? canTranscribe ? styles.fields : "grid gap-4 sm:grid-cols-3" : undefined}>
                                            {audioMode === "speech" && <>
                                                <Form.Item label={t("config.preferences.audioVoice")}>
                                                    <Select aria-label={t("config.preferences.audioVoice")} showSearch={{ optionFilterProp: "label" }}
                                                        value={speechVoice(config.audioVoice)} options={speechVoiceOptions(t)} onChange={value => updateConfig("audioVoice", value)} />
                                                </Form.Item>
                                                <Form.Item label={t("oneyesAudio.language")}>
                                                    <Select aria-label={t("oneyesAudio.language")} value={audioLanguage(config.audioLanguage, "speech")}
                                                        options={audioLanguages.map(value => ({ value, label: t(`oneyesAudio.languages.${value}`) }))}
                                                        onChange={value => updateConfig("audioLanguage", value)} />
                                                </Form.Item>
                                                <Form.Item label={t("config.preferences.audioFormat")}
                                                    extra={!["mp3", "wav"].includes(speechFormat(config.audioFormat)) && t("oneyesAudio.rawDownload")}>
                                                    <Select aria-label={t("config.preferences.audioFormat")} value={speechFormat(config.audioFormat)}
                                                        options={speechFormats.map(value => ({ value, label: value.toUpperCase() }))}
                                                        onChange={value => updateConfig("audioFormat", value)} />
                                                </Form.Item>
                                            </>}
                                            {canTranscribe && <Form.Item label={t("config.preferences.audioTranscriptFormat")}>
                                                <Select aria-label={t("config.preferences.audioTranscriptFormat")} value={transcriptionFormat(config.audioTranscriptFormat)}
                                                    options={transcriptionFormats.map(value => ({ value, label: t(`oneyesAudio.formats.${value}`) }))}
                                                    onChange={value => updateConfig("audioTranscriptFormat", value)} />
                                            </Form.Item>}
                                        </div>}
                                    </div>
                                </section>
                                <section className={styles.section} aria-labelledby="system-prompt-heading">
                                    <header>
                                        <h2 id="system-prompt-heading">{t("config.preferences.systemPrompt")}</h2>
                                        <p>{t("config.preferences.systemPromptDescription")}</p>
                                    </header>
                                    <Input.TextArea aria-label={t("config.preferences.systemPrompt")} rows={4} value={config.systemPrompt} placeholder={t("config.preferences.systemPromptPlaceholder")} onChange={(event) => updateConfig("systemPrompt", event.target.value)} />
                                </section>
                            </Form>
                        ),
                    },
                    {
                        key: "local-proxy",
                        label: t("config.tabs.localProxy"),
                        children: <ConfigLocalProxy />,
                    },
                    {
                        key: "prompt-sources",
                        label: t("config.tabs.promptSources"),
                        children: <ConfigPromptSources />,
                    },
                    {
                        key: "webdav",
                        label: "WebDAV",
                        children: (
                            <Form layout="vertical" requiredMark={false}>
                                <section className="rounded-lg border border-stone-200 p-3 dark:border-stone-800">
                                    <div className="mb-3 flex flex-wrap items-start justify-between gap-3">
                                        <div>
                                            <div className="flex items-center gap-2 text-sm font-semibold">
                                                <Cloud className="size-4" />
                                                {t("config.webdav.title")}
                                            </div>
                                            <div className="mt-1 text-xs text-stone-500">{t("config.webdav.description")}</div>
                                        </div>
                                        <div className="text-xs text-stone-500">{webdav.lastSyncedAt ? t("config.webdav.lastSynced", { time: formatWebdavTime(webdav.lastSyncedAt, locale) }) : t("config.webdav.neverSynced")}</div>
                                    </div>
                                    <fieldset disabled={testingWebdav || syncingWebdav} className="grid min-w-0 gap-4 border-0 p-0 md:grid-cols-2">
                                        <Form.Item label={t("config.webdav.url")} className="mb-4">
                                            <Input value={webdav.url} placeholder="https://nas.example.com/webdav" onChange={(event) => updateWebdavConfig("url", event.target.value)} />
                                        </Form.Item>
                                        <Form.Item label={t("config.webdav.directory")} extra={t("config.webdav.directoryDescription", { manifest: WEBDAV_MANIFEST_FILE_NAME })} className="mb-4">
                                            <Input value={webdav.directory} placeholder="infinite-canvas" onChange={(event) => updateWebdavConfig("directory", event.target.value)} />
                                        </Form.Item>
                                        <Form.Item label={t("config.webdav.username")} className="mb-0">
                                            <Input value={webdav.username} autoComplete="username" onChange={(event) => updateWebdavConfig("username", event.target.value)} />
                                        </Form.Item>
                                        <Form.Item label={t("config.webdav.password")} className="mb-0">
                                            <Input.Password value={webdav.password} autoComplete="current-password" onChange={(event) => updateWebdavConfig("password", event.target.value)} />
                                        </Form.Item>
                                    </fieldset>
                                    <div className="mt-4 flex flex-wrap items-center gap-2">
                                        <Button icon={<Wifi className="size-4" />} disabled={!webdavReady || syncingWebdav} loading={testingWebdav} onClick={() => void testWebdav()}>
                                            {t("config.webdav.test")}
                                        </Button>
                                        <Button type="primary" icon={<RefreshCw className="size-4" />} disabled={!webdavReady || testingWebdav} loading={syncingWebdav} onClick={() => void syncWebdav()}>
                                            {t(syncingWebdav ? "config.webdav.syncing" : "config.webdav.syncNow")}
                                        </Button>
                                        {webdavSyncStatus ? <span className="text-xs text-stone-500">{syncStageLabel(webdavSyncStatus, t)}</span> : null}
                                    </div>
                                    {syncingWebdav || webdavSyncStatus ? <WebdavProgressGrid progress={webdavDomainProgress} t={t} /> : null}
                                </section>
                            </Form>
                        ),
                    },
                    {
                        key: "local-storage",
                        label: t("config.tabs.localStorage"),
                        children: <ConfigLocalStorage active={activeTab === "local-storage"} />,
                    },
                ]}
            />
            <Modal open={confirmStreaming} destroyOnHidden title={t("config.preferences.streamingImageConfirmTitle")} okText={t("config.preferences.streamingImageConfirm")} cancelText={t("config.preferences.keepAsyncImages")} onCancel={() => setConfirmStreaming(false)} onOk={() => { updateConfig("asyncImageGeneration", false); setConfirmStreaming(false); }}>
                <p className="leading-relaxed">{t("config.preferences.streamingImageRisk")}</p>
            </Modal>
        </>
    );
}

export function AppConfigModal() {
    const { message } = App.useApp();
    const { t } = useTranslation();
    const isConfigOpen = useConfigStore((state) => state.isConfigOpen);
    const configTab = useConfigStore((state) => state.configTab);
    const setConfigDialogOpen = useConfigStore((state) => state.setConfigDialogOpen);
    const editingModels = configTab === "channels";
    const finishConfig = () => {
        const { config, shouldPromptContinue, clearPromptContinue } = useConfigStore.getState();
        setConfigDialogOpen(false);
        if (!config.channels.some((channel) => channel.baseUrl.trim() && channel.apiKey.trim() && channel.models.length)) return;
        message.success(t(shouldPromptContinue ? "config.savedContinue" : "config.saved"));
        clearPromptContinue();
    };

    return (
        <Modal
            title={<div className="text-lg font-semibold">{t(editingModels ? "config.tabs.channels" : "config.title")}</div>}
            open={isConfigOpen}
            width={980}
            centered
            onCancel={() => setConfigDialogOpen(false)}
            destroyOnHidden={editingModels}
            styles={{ body: { maxHeight: "72vh", overflowY: "auto", paddingRight: 12 } }}
            footer={<Button type="primary" onClick={finishConfig}>{t("common.done")}</Button>}
        >
            {configTab === "channels" ? <OneYesAccountPanel /> : <AppConfigPanel initialTab={configTab} />}
        </Modal>
    );
}

function normalizeImageCount(value: string) {
    return String(Math.max(1, Math.min(15, Math.floor(Math.abs(Number(value)) || 3))));
}

function formatWebdavTime(value: string, locale: AppLocale) {
    return new Date(value).toLocaleString(locale, { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}

function WebdavProgressGrid({ progress, t }: { progress: Record<AppSyncDomainKey, WebdavDomainProgress>; t: TFunction }) {
    return (
        <div className="mt-3 grid gap-2">
            {webdavDomainKeys.map((key) => {
                const item = progress[key];
                const count = item.total ? `${item.current || 0}/${item.total}` : "";
                return (
                    <div key={key} className="rounded-md border border-stone-200 px-3 py-2 dark:border-stone-800">
                        <div className="mb-1 flex min-w-0 items-center justify-between gap-3 text-xs">
                            <span className="shrink-0 font-medium text-stone-700 dark:text-stone-200">{t(`config.webdav.domains.${domainTranslationKey(key)}`)}</span>
                            <span className="min-w-0 truncate text-right text-stone-500" title={syncStageLabel(item.stage, t)}>
                                {syncStageLabel(item.stage, t)}
                                {count ? ` · ${count}` : ""}
                            </span>
                        </div>
                        <Progress percent={getWebdavProgressPercent(item)} size="small" status={getWebdavProgressStatus(item)} showInfo={false} />
                    </div>
                );
            })}
        </div>
    );
}

function domainTranslationKey(domain: AppSyncDomainKey) {
    if (domain === "image-workbench") return "imageWorkbench";
    if (domain === "video-workbench") return "videoWorkbench";
    return domain;
}

function syncStageLabel(stage: string, t: TFunction) {
    if (stage === "同步中") return t("config.webdav.syncing");
    if (stage === "等待本地数据加载") return t("config.webdav.stages.localWaiting");
    if (stage === "同步完成") return t("config.webdav.stages.syncComplete");
    if (stage === "等待同步") return t("config.webdav.stages.waiting");
    if (stage === "读取远端清单") return t("config.webdav.stages.remoteManifest");
    if (stage === "读取本地数据") return t("config.webdav.stages.localData");
    if (stage === "下载缺失媒体") return t("config.webdav.stages.downloadMedia");
    if (stage === "写入本地合并结果") return t("config.webdav.stages.writeMerge");
    if (stage === "上传新增媒体") return t("config.webdav.stages.uploadMedia");
    if (stage === "媒体已齐全") return t("config.webdav.stages.mediaReady");
    if (stage === "媒体无需上传") return t("config.webdav.stages.mediaSkipped");
    if (stage === "检查缺失媒体") return t("config.webdav.stages.checkMissingMedia");
    if (stage === "下载媒体") return t("config.webdav.stages.downloadMediaFile");
    if (stage === "检查本地媒体") return t("config.webdav.stages.checkLocalMedia");
    if (stage.startsWith("上传媒体 ")) return t("config.webdav.stages.uploadMediaFile", { size: stage.slice(5) });
    if (stage === "完成") return t("config.webdav.stages.complete");
    if (stage.startsWith("上传清单 ")) return t("config.webdav.stages.uploadManifest", { size: stage.slice(5) });
    return stage;
}

function getWebdavProgressPercent(item: WebdavDomainProgress) {
    if (item.status === "success") return 100;
    if (item.total) return Math.min(100, Math.round(((item.current || 0) / item.total) * 100));
    if (item.status === "exception") return 100;
    if (item.stage === "等待同步") return 0;
    if (item.stage === "读取远端清单") return 12;
    if (item.stage === "读取本地数据") return 24;
    if (item.stage === "下载缺失媒体") return 36;
    if (item.stage === "写入本地合并结果") return 58;
    if (item.stage === "上传新增媒体") return 66;
    if (item.stage === "媒体已齐全" || item.stage === "媒体无需上传") return 74;
    if (item.stage.startsWith("上传清单")) return 90;
    return item.status === "active" ? 30 : 0;
}

function getWebdavProgressStatus(item: WebdavDomainProgress): "normal" | "active" | "success" | "exception" {
    if (item.status === "success" || item.status === "exception") return item.status;
    return item.status === "active" ? "active" : "normal";
}

function formatBytes(bytes: number) {
    if (bytes < 1024) return `${bytes}B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
}
