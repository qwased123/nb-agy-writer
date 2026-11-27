export interface PreparedImageUpload {
    readonly dataBase64: string;
    readonly mimeType: string;
    readonly fileName: string;
    readonly byteSize: number;
    readonly thumbDataUrl: string;
    readonly previewDataUrl: string;
}

const MAX_UPLOAD_BYTES = 520 * 1024;
const MAX_DIMENSION = 1600;
const THUMB_MAX_DIM = 144;
const ALLOWED_INPUT_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

function readFileAsDataUrl(blob: Blob): Promise<string> {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
            if (typeof reader.result === "string") resolve(reader.result);
            else reject(new Error("无法读取图片数据"));
        };
        reader.onerror = () => reject(new Error("读取图片失败"));
        reader.readAsDataURL(blob);
    });
}

function loadImageElement(src: string): Promise<HTMLImageElement> {
    return new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error("图片解码失败"));
        img.src = src;
    });
}

function stripDataUrlHeader(dataUrl: string): {mimeType: string; base64: string} {
    const match = /^data:([^;]+);base64,(.+)$/i.exec(dataUrl);
    if (!match) {
        return {mimeType: "image/png", base64: dataUrl};
    }
    return {mimeType: match[1].toLowerCase(), base64: match[2]};
}

function base64ByteSize(base64: string): number {
    const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
    return Math.max(0, Math.floor((base64.length * 3) / 4) - padding);
}

function renderCanvasDataUrl(
    img: HTMLImageElement,
    maxDim: number,
    mimeType: string,
    quality?: number,
): string {
    const srcW = img.naturalWidth || img.width || 1;
    const srcH = img.naturalHeight || img.height || 1;
    const scale = Math.min(1, maxDim / Math.max(srcW, srcH));
    const dstW = Math.max(1, Math.round(srcW * scale));
    const dstH = Math.max(1, Math.round(srcH * scale));
    const canvas = document.createElement("canvas");
    canvas.width = dstW;
    canvas.height = dstH;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("浏览器 Canvas 上下文不可用");
    ctx.drawImage(img, 0, 0, dstW, dstH);
    return quality !== undefined ? canvas.toDataURL(mimeType, quality) : canvas.toDataURL(mimeType);
}

/**
 * Prepares a user-selected/pasted image for RPC staging:
 * keeps payload comfortably under NeuroBook's 1 MiB WebSocket frame limit and builds a small thumbnail.
 */
export async function prepareImageForUpload(file: File): Promise<PreparedImageUpload> {
    const rawMime = (file.type || "image/png").toLowerCase();
    const mimeType = ALLOWED_INPUT_MIMES.has(rawMime) ? rawMime : "image/png";
    const fileName = file.name?.trim() || `image-${String(Date.now())}.png`;

    const originalDataUrl = await readFileAsDataUrl(file);
    const img = await loadImageElement(originalDataUrl);
    const thumbDataUrl = renderCanvasDataUrl(img, THUMB_MAX_DIM, "image/jpeg", 0.72);

    if (mimeType === "image/gif") {
        const parsed = stripDataUrlHeader(originalDataUrl);
        const bytes = base64ByteSize(parsed.base64);
        if (bytes > MAX_UPLOAD_BYTES) {
            throw new Error(`动图 GIF 体积 (${Math.round(bytes / 1024)} KB) 超过 520 KB 传输上限，请压缩后再发送`);
        }
        return {
            dataBase64: parsed.base64,
            mimeType: "image/gif",
            fileName,
            byteSize: bytes,
            thumbDataUrl,
            previewDataUrl: originalDataUrl,
        };
    }

    const origParsed = stripDataUrlHeader(originalDataUrl);
    const origBytes = base64ByteSize(origParsed.base64);
    const withinDim = Math.max(img.naturalWidth, img.naturalHeight) <= MAX_DIMENSION;
    if (origBytes <= MAX_UPLOAD_BYTES && withinDim && ALLOWED_INPUT_MIMES.has(origParsed.mimeType)) {
        return {
            dataBase64: origParsed.base64,
            mimeType: origParsed.mimeType,
            fileName,
            byteSize: origBytes,
            thumbDataUrl,
            previewDataUrl: originalDataUrl,
        };
    }

    const attempts: Array<{maxDim: number; mime: string; quality: number}> = [
        {maxDim: MAX_DIMENSION, mime: "image/webp", quality: 0.86},
        {maxDim: MAX_DIMENSION, mime: "image/jpeg", quality: 0.82},
        {maxDim: 1280, mime: "image/jpeg", quality: 0.72},
        {maxDim: 1024, mime: "image/jpeg", quality: 0.62},
        {maxDim: 800, mime: "image/jpeg", quality: 0.52},
    ];

    for (const attempt of attempts) {
        const candidateUrl = renderCanvasDataUrl(img, attempt.maxDim, attempt.mime, attempt.quality);
        const parsed = stripDataUrlHeader(candidateUrl);
        const bytes = base64ByteSize(parsed.base64);
        if (bytes <= MAX_UPLOAD_BYTES) {
            return {
                dataBase64: parsed.base64,
                mimeType: parsed.mimeType,
                fileName,
                byteSize: bytes,
                thumbDataUrl,
                previewDataUrl: candidateUrl,
            };
        }
    }

    throw new Error("图片压缩后仍超过传输上限，请裁剪后再尝试");
}
