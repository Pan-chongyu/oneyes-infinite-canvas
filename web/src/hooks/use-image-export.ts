import { App } from "antd";
import { useCallback } from "react";
import { exportOriginalImage, type OriginalImage } from "@/services/image-export";

const steps = { reading: "正在读取原图…", choosing: "请选择保存位置", writing: "正在写入原图…" };

export function useImageExport() {
    const { message } = App.useApp();
    return useCallback((input: OriginalImage) => {
        const key = "original-export-" + crypto.randomUUID();
        void exportOriginalImage(input, step => {
            void message.open({ key, type: "loading", content: steps[step], duration: 0 });
        }).then(status => {
            if (status === "saved") void message.success({ key, content: "已保存原图" });
            else message.destroy(key);
        }).catch(() => message.error({ key, content: "保存未完成，请检查原图和保存位置" }));
    }, [message]);
}
