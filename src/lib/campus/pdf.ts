import fs from "node:fs/promises";
import path from "node:path";
import type { BrowserContext } from "playwright";
import { extractText } from "unpdf";

const MAX_EXTRACTED_CHARS = 120_000;

export interface ExtractedPdfResult {
  localFilePath: string;
  finalUrl: string;
  title: string;
  totalPages: number;
  extractedText: string;
  byteLength: number;
}

function sanitizeFilename(raw: string): string {
  let normalized = raw;
  // HTTP Content-Disposition filename="..." is sometimes ISO-8859-1 decoded UTF-8 bytes (mojibake like Ã³)
  if (/Ã[\x80-\xbf]/.test(normalized)) {
    try {
      const recovered = Buffer.from(normalized, "latin1").toString("utf8");
      if (!recovered.includes("\ufffd")) {
        normalized = recovered;
      }
    } catch {
      // keep raw
    }
  }

  const decoded = (() => {
    try {
      return decodeURIComponent(normalized);
    } catch {
      return normalized;
    }
  })();

  const cleaned = decoded
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
    .replace(/\s+/g, " ")
    .trim();

  if (!cleaned) return `documento-${Date.now()}.pdf`;
  return cleaned.toLowerCase().endsWith(".pdf") ? cleaned : `${cleaned}.pdf`;
}

function extractFilenameFromHeaders(
  contentDisposition: string | undefined,
  finalUrl: string,
  fallbackTitle: string
): string {
  if (contentDisposition) {
    const utf8Match = contentDisposition.match(/filename\*=UTF-8''([^;]+)/i);
    if (utf8Match?.[1]) {
      return sanitizeFilename(utf8Match[1]);
    }
    const basicMatch = contentDisposition.match(/filename="?([^";]+)"?/i);
    if (basicMatch?.[1]) {
      return sanitizeFilename(basicMatch[1]);
    }
  }

  try {
    const parsed = new URL(finalUrl);
    const lastSeg = parsed.pathname.split("/").filter(Boolean).pop();
    if (lastSeg && lastSeg.toLowerCase().endsWith(".pdf")) {
      return sanitizeFilename(lastSeg);
    }
  } catch {
    // ignore URL parse error
  }

  return sanitizeFilename(fallbackTitle || "material.pdf");
}

export async function downloadAndExtractPdf(params: {
  context: BrowserContext;
  url: string;
  classId: number;
  fallbackTitle: string;
}): Promise<ExtractedPdfResult | null> {
  const response = await params.context.request.get(params.url, {
    timeout: 45000,
    maxRedirects: 8,
  });

  if (!response.ok()) {
    return null;
  }

  const headers = response.headers();
  const contentType = (headers["content-type"] || "").toLowerCase();
  const finalUrl = response.url();

  // Some Moodle mod/resource links return an HTML page embedding the PDF instead of direct PDF
  if (contentType.includes("text/html")) {
    const html = (await response.body()).toString("utf8");
    const embeddedMatch =
      html.match(/href="(https?:\/\/[^"]*pluginfile\.php[^"]*\.pdf[^"]*)"/i) ??
      html.match(/data="(https?:\/\/[^"]*pluginfile\.php[^"]*\.pdf[^"]*)"/i) ??
      html.match(/src="(https?:\/\/[^"]*pluginfile\.php[^"]*\.pdf[^"]*)"/i);

    if (!embeddedMatch?.[1]) {
      return null;
    }

    const pdfUrl = embeddedMatch[1].replace(/&amp;/g, "&");
    return downloadAndExtractPdf({
      ...params,
      url: pdfUrl,
    });
  }

  const looksLikePdf =
    contentType.includes("application/pdf") ||
    finalUrl.toLowerCase().includes(".pdf");

  if (!looksLikePdf) {
    return null;
  }

  const buffer = await response.body();
  if (buffer.length === 0) {
    return null;
  }

  const fileName = extractFilenameFromHeaders(
    headers["content-disposition"],
    finalUrl,
    params.fallbackTitle
  );

  const downloadDir = path.resolve(
    process.cwd(),
    "storage",
    "downloads",
    `class-${params.classId}`
  );
  await fs.mkdir(downloadDir, { recursive: true });

  const localAbsPath = path.join(downloadDir, fileName);
  await fs.writeFile(localAbsPath, buffer);

  const parsed = await extractText(new Uint8Array(buffer), {
    mergePages: true,
  });

  const cleanText = parsed.text
    .replace(/\r\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, MAX_EXTRACTED_CHARS);

  const relativePath = path
    .relative(process.cwd(), localAbsPath)
    .replace(/\\/g, "/");

  return {
    localFilePath: relativePath,
    finalUrl,
    title: params.fallbackTitle || fileName.replace(/\.pdf$/i, ""),
    totalPages: parsed.totalPages,
    extractedText: cleanText,
    byteLength: buffer.length,
  };
}
