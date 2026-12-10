import { Copy } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useCopyText } from "@/hooks/use-copy-text";
import { audioRecordId, audioRecordLabel, audioSubmissionDetails, type AudioSubmission } from "@/lib/oneyes-audio";

export function AudioSubmissionNotice({ record }: { record: AudioSubmission }) {
    const { t } = useTranslation();
    const copyText = useCopyText();
    return <div className="space-y-1 text-xs leading-relaxed" data-audio-submission={record.state}>
        <p role="status" className="m-0!">{audioSubmissionDetails(record)}</p>
        {audioRecordId(record) && <button type="button"
            className="inline-flex max-w-full items-center gap-1.5 rounded px-1.5 py-1 text-left text-muted-foreground hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
            title={audioRecordLabel(record)}
            onMouseDown={event => event.stopPropagation()}
            onPointerDown={event => event.stopPropagation()}
            onClick={() => copyText(audioRecordId(record), t("oneyesAudio.recordCopied"))}>
            <Copy aria-hidden size={12} />{t("oneyesAudio.copyRecord")}
        </button>}
    </div>;
}
