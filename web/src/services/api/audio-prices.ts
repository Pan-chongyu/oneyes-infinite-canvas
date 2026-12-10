import { create } from "zustand";

import { AUDIO_GROUP_ID, audioOperation, audioText, STT_MODEL, TTS_MODEL } from "@/lib/oneyes-audio";
import { queryClient } from "@/lib/query-client";
import { OPENAI_BASE_URL, withLocalProxy } from "@/stores/use-config-store";
import { VIDEO_CATALOG_REFRESH_MS } from "../../../../desktop/video-catalog.mjs";

type AudioPrices = Partial<Record<"speech" | "transcription", number>>;
const referencePrices = { speech: 94.5, transcription: 0.63018 };
export const useAudioPrices = create<{ prices: AudioPrices }>(() => ({ prices: {} }));

export function readAudioPrices(payload: unknown): AudioPrices {
    const value = payload as { code?: unknown; data?: { groups?: unknown } } | null;
    if (value?.code !== 0 || !Array.isArray(value.data?.groups)) throw Error("Invalid OneYes model metadata");
    const audio = value.data.groups.find(group => group?.id === AUDIO_GROUP_ID);
    if (!Array.isArray(audio?.models)) return {};
    const prices: AudioPrices = {};
    for (const model of audio.models) {
        // A generic token or per-request price does not describe either audio unit.
        const price = model?.pricing;
        const amount = price?.unit_price;
        if (price?.currency !== "USD" || typeof amount !== "number" || !Number.isFinite(amount) || amount < 0) continue;
        if (model.name === TTS_MODEL && price.unit === "million_input_characters") prices.speech = amount;
        if (model.name === STT_MODEL && price.unit === "audio_hour") prices.transcription = amount;
    }
    return prices;
}

export async function syncAudioPrices(force = false) {
    const queryKey = ["oneyes-audio-prices"];
    const cached = queryClient.getQueryState(queryKey);
    if (!force && cached?.status === "error" && Date.now() - cached.errorUpdatedAt < VIDEO_CATALOG_REFRESH_MS) return;
    try {
        const prices = await queryClient.fetchQuery({
            queryKey,
            staleTime: force ? 0 : VIDEO_CATALOG_REFRESH_MS,
            queryFn: async ({ signal }) => {
                const path = "/api/v1/model-plaza";
                const url = window.oneYesDesktop ? `oneyes-canvas://app/oneyes-api${path}` : withLocalProxy(OPENAI_BASE_URL + path);
                const response = await fetch(url, { signal, credentials: "omit", redirect: "error", headers: { Accept: "application/json" } });
                if (!response.ok) throw Error("OneYes model metadata unavailable");
                return readAudioPrices(await response.json());
            },
        });
        const previous = useAudioPrices.getState().prices;
        if (previous.speech !== prices.speech || previous.transcription !== prices.transcription) useAudioPrices.setState({ prices });
    } catch { /* Keep the last successful unit prices while the site is unavailable. */ }
}

export function audioModelInformation(model: string | undefined, prices: AudioPrices, locale: string) {
    const operation = audioOperation(model);
    if (!operation) return "";
    const amount = new Intl.NumberFormat(locale, { style: "currency", currency: "USD", currencyDisplay: "narrowSymbol", maximumFractionDigits: 9 })
        .format(prices[operation] ?? referencePrices[operation]);
    return audioText(operation === "speech" ? "speechPrice" : "transcriptionPrice", { amount });
}
