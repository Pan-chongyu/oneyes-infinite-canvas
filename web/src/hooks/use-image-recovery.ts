import { App } from "antd";
import { useCallback } from "react";
import { imageTasks } from "@/stores/use-image-task-store";

// An existing receipt never falls through to the paid "generate" action,
// even if its local record is missing, expired, or already finished.
export function useImageRecovery() {
    const { message } = App.useApp();
    return useCallback(async (id: string) => {
        const task = imageTasks.tasks.get(id);
        if (!task) { void message.warning("本机缺少原任务记录，请核对用量。不会重新生成。"); return; }
        if (task.status === "completed") { void message.info("原任务已完成，请在生成记录中查看原图。"); return; }
        if (task.status === "failed") { void message.info("原任务已结束，无法继续取图。如需重新生成，请手动发起新任务。"); return; }
        if (!task.remoteId || task.status === "uncertain") { void message.warning("提交结果待核实，请先核对用量。不会重新生成。"); return; }
        const key = "image-recovery-" + id;
        void message.open({ key, type: "loading", content: "正在继续取回原图…", duration: 0 });
        try {
            await imageTasks.resume(id);
            const status = imageTasks.tasks.get(id)?.status;
            if (status === "credentials") void message.warning({ key, content: "请恢复提交时的账号和 API Key 后继续取图。" });
            else if (status === "completed") void message.success({ key, content: "原图已保存到本机" });
            else if (status === "failed") void message.warning({ key, content: "原任务已结束，请查看任务详情。" });
            else void message.info({ key, content: "正在取回原任务，不会重新生成" });
        } catch { void message.error({ key, content: "暂时无法取图，已保留原任务。" }); }
    }, [message]);
}
