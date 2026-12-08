import { and, eq, like } from "drizzle-orm";
import { chromium } from "playwright";
import { db } from "@/db";
import { campusMaterials, classes, type NewCampusMaterial } from "@/db/schema";
import { downloadAndExtractPdf } from "./pdf";
import { readExistingStorageStatePath } from "./session";

export interface IngestCampusParams {
  classId: number;
  url: string;
  replaceScraped?: boolean;
  followSubpages?: boolean;
  maxPdfs?: number;
  maxSubpages?: number;
}

export interface IngestCampusResult {
  ok: boolean;
  requiresAuth?: boolean;
  classId: number;
  requestedUrl: string;
  finalUrl: string;
  pageTitle: string;
  materialsSaved: number;
  pdfsExtracted: number;
  subpagesVisited: number;
  noticesFound: number;
  assignmentsFound: number;
  linksSaved: number;
  message: string;
}

interface CandidateLink {
  title: string;
  href: string;
  category: "pdf" | "assignment" | "notice" | "page" | "link";
}

function isLoginWallUrl(urlStr: string): boolean {
  const lower = urlStr.toLowerCase();
  return (
    lower.includes("/login/index.php") ||
    lower.includes("auth/saml") ||
    lower.includes("usuarios.unlp.edu.ar") ||
    lower.includes("/idp/")
  );
}

function normalizeUrlKey(urlStr: string): string {
  try {
    const u = new URL(urlStr);
    u.hash = "";
    return u.toString();
  } catch {
    return urlStr;
  }
}

export async function ingestCampusUrl(
  params: IngestCampusParams
): Promise<IngestCampusResult> {
  const [classRow] = await db
    .select()
    .from(classes)
    .where(eq(classes.id, params.classId));

  if (!classRow) {
    throw new Error(`No se encontró la clase con id=${params.classId}.`);
  }

  const replaceScraped = params.replaceScraped ?? true;
  const followSubpages = params.followSubpages ?? true;
  const maxPdfs = Math.min(Math.max(params.maxPdfs ?? 6, 0), 15);
  const maxSubpages = Math.min(Math.max(params.maxSubpages ?? 5, 0), 12);

  const statePath = await readExistingStorageStatePath();
  const browser = await chromium.launch({ headless: true });

  try {
    const context = await browser.newContext(
      statePath ? { storageState: statePath } : {}
    );
    const page = await context.newPage();

    await page.goto(params.url, {
      waitUntil: "domcontentloaded",
      timeout: 35000,
    });
    await page.waitForTimeout(900);

    const finalUrl = page.url();
    const pageTitle = (await page.title()).trim() || "Página del Campus";

    // Detect if campus redirected directly to an authentication wall
    const loginWallCheck = await page.evaluate(() => {
      const mainEl =
        document.querySelector("#region-main, main, [role='main']") ??
        document.body;
      const hasPasswordInMain = Boolean(
        mainEl?.querySelector("input[type='password']")
      );
      const mainTextLen = ((mainEl as HTMLElement)?.innerText || "").trim().length;
      return { hasPasswordInMain, mainTextLen };
    });

    if (
      isLoginWallUrl(finalUrl) ||
      (loginWallCheck.hasPasswordInMain && loginWallCheck.mainTextLen < 1200)
    ) {
      return {
        ok: false,
        requiresAuth: true,
        classId: classRow.id,
        requestedUrl: params.url,
        finalUrl,
        pageTitle,
        materialsSaved: 0,
        pdfsExtracted: 0,
        subpagesVisited: 0,
        noticesFound: 0,
        assignmentsFound: 0,
        linksSaved: 0,
        message:
          "El campus solicitó autenticación. Inicia sesión con Playwright (sin guardar contraseñas) y vuelve a intentar la ingesta.",
      };
    }

    const originUrl = new URL(finalUrl);
    const originHost = originUrl.origin;

    const extracted = await page.evaluate(() => {
      const mainRoot =
        document.querySelector("#region-main, main, [role='main']") ??
        document.body;

      // Clone mainRoot and strip noise before extracting readable text
      const clone = mainRoot.cloneNode(true) as HTMLElement;
      const noiseSelectors = [
        "script",
        "style",
        "noscript",
        "nav",
        "footer",
        ".block_online_users",
        ".block_calendar_month",
        ".sr-only",
        ".visually-hidden",
        ".loginpanel",
      ];
      for (const sel of noiseSelectors) {
        clone.querySelectorAll(sel).forEach((el) => el.remove());
      }

      const mainText = (clone.innerText || "")
        .replace(/\r\n/g, "\n")
        .replace(/[ \t]+\n/g, "\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();

      // Inline forum/news posts if present on page
      const inlineNotices: Array<{ title: string; text: string }> = [];
      document
        .querySelectorAll(".forumpost, .block_news_items li.post")
        .forEach((node, idx) => {
          const heading =
            node.querySelector("h3, .subject, .head")?.textContent?.trim() ||
            `Aviso #${idx + 1}`;
          const body = (node as HTMLElement).innerText
            ?.replace(/\s+/g, " ")
            .trim();
          if (body && body.length > 20) {
            inlineNotices.push({
              title: heading.slice(0, 140),
              text: body.slice(0, 4000),
            });
          }
        });

      // Extract relevant links from mainRoot (or fallback to #page / body for Moodle nav links)
      const linkScope = mainRoot.querySelectorAll("a[href]").length >= 3
        ? mainRoot
        : document.body;

      const rawLinks: Array<{ title: string; href: string }> = [];
      linkScope.querySelectorAll("a[href]").forEach((a) => {
        const anchor = a as HTMLAnchorElement;
        const href = anchor.href;
        if (!href || !href.startsWith("http")) return;
        const title = (anchor.innerText || anchor.textContent || "")
          .replace(/\s+/g, " ")
          .trim();
        rawLinks.push({ title, href });
      });

      return { mainText, inlineNotices, rawLinks };
    });

    // Categorize and deduplicate candidate links
    const seenUrls = new Set<string>();
    const candidates: CandidateLink[] = [];

    for (const item of extracted.rawLinks) {
      const normalized = normalizeUrlKey(item.href);
      if (seenUrls.has(normalized)) continue;

      const lowerUrl = normalized.toLowerCase();
      const lowerTitle = item.title.toLowerCase();

      // Skip boilerplate Moodle navigation / user profile / lang / calendar / login links
      if (
        lowerUrl === normalizeUrlKey(finalUrl) ||
        lowerUrl.includes("/login/") ||
        lowerUrl.includes("auth/saml") ||
        lowerUrl.includes("/user/view.php") ||
        lowerUrl.includes("/calendar/view.php") ||
        lowerUrl.includes("?lang=") ||
        lowerUrl.includes("#")
      ) {
        continue;
      }

      seenUrls.add(normalized);

      let category: CandidateLink["category"] = "link";
      if (
        lowerUrl.endsWith(".pdf") ||
        lowerUrl.includes(".pdf?") ||
        lowerUrl.includes("/mod/resource/view.php") ||
        lowerUrl.includes("/pluginfile.php/")
      ) {
        category = "pdf";
      } else if (
        lowerUrl.includes("/mod/assign/") ||
        lowerUrl.includes("/mod/quiz/") ||
        lowerUrl.includes("/mod/workshop/") ||
        /\b(consigna|trabajo pr[aá]ctico|tp\s*\d+|entrega|parcial)\b/i.test(
          lowerTitle
        )
      ) {
        category = "assignment";
      } else if (
        lowerUrl.includes("/mod/forum/") ||
        /\b(aviso|novedad|foro|anuncio)\b/i.test(lowerTitle)
      ) {
        category = "notice";
      } else if (
        lowerUrl.includes("/mod/page/view.php") ||
        lowerUrl.includes("/mod/book/view.php") ||
        lowerUrl.includes("/mod/folder/view.php") ||
        lowerUrl.includes("/mod/url/view.php")
      ) {
        category = "page";
      }

      candidates.push({
        title: item.title || normalized,
        href: normalized,
        category,
      });
    }

    const materialsToInsert: NewCampusMaterial[] = [];
    const sourceTag = JSON.stringify({
      source: "playwright",
      ingestedFrom: finalUrl,
    });

    if (extracted.mainText.length > 0) {
      materialsToInsert.push({
        classId: classRow.id,
        type: "page_text",
        title: `Contenido principal: ${pageTitle}`.slice(0, 180),
        sourceUrl: finalUrl,
        extractedText: extracted.mainText.slice(0, 60_000),
        metadataJson: sourceTag,
      });
    }

    let noticesFound = 0;
    for (const notice of extracted.inlineNotices) {
      noticesFound++;
      materialsToInsert.push({
        classId: classRow.id,
        type: "notice",
        title: notice.title,
        sourceUrl: finalUrl,
        extractedText: notice.text,
        metadataJson: sourceTag,
      });
    }

    // 1. Download and extract PDFs
    const handledSourceUrls = new Set<string>();
    const pdfCandidates = candidates
      .filter((c) => c.category === "pdf")
      .slice(0, maxPdfs);

    let pdfsExtracted = 0;
    for (const pdfLink of pdfCandidates) {
      handledSourceUrls.add(pdfLink.href);
      try {
        const pdfData = await downloadAndExtractPdf({
          context,
          url: pdfLink.href,
          classId: classRow.id,
          fallbackTitle: pdfLink.title,
        });

        if (pdfData && pdfData.extractedText.length > 0) {
          handledSourceUrls.add(normalizeUrlKey(pdfData.finalUrl));
          pdfsExtracted++;
          materialsToInsert.push({
            classId: classRow.id,
            type: "pdf",
            title: pdfData.title.slice(0, 180),
            sourceUrl: pdfData.finalUrl,
            localFilePath: pdfData.localFilePath,
            extractedText: pdfData.extractedText,
            metadataJson: JSON.stringify({
              source: "playwright",
              ingestedFrom: finalUrl,
              totalPages: pdfData.totalPages,
              byteLength: pdfData.byteLength,
            }),
          });
        } else {
          // Keep as link if resource wasn't a PDF (e.g. non-PDF file)
          materialsToInsert.push({
            classId: classRow.id,
            type: "link",
            title: pdfLink.title.slice(0, 180),
            sourceUrl: pdfLink.href,
            extractedText: null,
            metadataJson: sourceTag,
          });
        }
      } catch {
        materialsToInsert.push({
          classId: classRow.id,
          type: "link",
          title: pdfLink.title.slice(0, 180),
          sourceUrl: pdfLink.href,
          extractedText: null,
          metadataJson: sourceTag,
        });
      }
    }

    // 2. Optionally follow same-origin assignments, notices, and Moodle pages
    let subpagesVisited = 0;
    let assignmentsFound = 0;

    if (followSubpages && maxSubpages > 0) {
      const subpageQueue = [
        ...candidates.filter((c) => c.category === "assignment"),
        ...candidates.filter((c) => c.category === "notice"),
        ...candidates.filter((c) => c.category === "page"),
      ]
        .filter((c) => c.href.startsWith(originHost))
        .slice(0, maxSubpages);

      for (const sub of subpageQueue) {
        try {
          const subPage = await context.newPage();
          await subPage.goto(sub.href, {
            waitUntil: "domcontentloaded",
            timeout: 20000,
          });
          await subPage.waitForTimeout(400);

          const subUrl = subPage.url();
          if (!isLoginWallUrl(subUrl)) {
            const subData = await subPage.evaluate(() => {
              const root =
                document.querySelector("#region-main, main, [role='main']") ??
                document.body;
              const clone = root.cloneNode(true) as HTMLElement;
              clone
                .querySelectorAll("script, style, nav, footer")
                .forEach((el) => el.remove());
              const text = (clone.innerText || "")
                .replace(/\r\n/g, "\n")
                .replace(/\n{3,}/g, "\n\n")
                .trim();
              const title = document.title.trim();
              return { title, text };
            });

            if (subData.text.length > 30) {
              subpagesVisited++;
              const materialType =
                sub.category === "assignment"
                  ? "assignment"
                  : sub.category === "notice"
                    ? "notice"
                    : "page_text";

              if (materialType === "assignment") assignmentsFound++;
              if (materialType === "notice") noticesFound++;

              materialsToInsert.push({
                classId: classRow.id,
                type: materialType,
                title: (sub.title || subData.title).slice(0, 180),
                sourceUrl: subUrl,
                extractedText: subData.text.slice(0, 40_000),
                metadataJson: sourceTag,
              });
            }
          }
          await subPage.close();
        } catch {
          // Non-fatal: still save link below if subpage failed
          materialsToInsert.push({
            classId: classRow.id,
            type:
              sub.category === "assignment"
                ? "assignment"
                : sub.category === "notice"
                  ? "notice"
                  : "link",
            title: sub.title.slice(0, 180),
            sourceUrl: sub.href,
            extractedText: null,
            metadataJson: sourceTag,
          });
        }
      }
    }

    // 3. Save remaining useful links (capped at 15)
    const alreadyAddedUrls = new Set([
      ...handledSourceUrls,
      ...materialsToInsert
        .map((m) => m.sourceUrl)
        .filter((u): u is string => Boolean(u)),
    ]);

    let linksSaved = 0;
    for (const item of candidates) {
      if (linksSaved >= 15) break;
      if (alreadyAddedUrls.has(item.href)) continue;

      alreadyAddedUrls.add(item.href);
      linksSaved++;
      const mappedType =
        item.category === "assignment"
          ? "assignment"
          : item.category === "notice"
            ? "notice"
            : "link";

      if (mappedType === "assignment") assignmentsFound++;
      if (mappedType === "notice") noticesFound++;

      materialsToInsert.push({
        classId: classRow.id,
        type: mappedType,
        title: item.title.slice(0, 180),
        sourceUrl: item.href,
        extractedText: null,
        metadataJson: sourceTag,
      });
    }

    // Replace previously Playwright-scraped materials for this class (keep manual materials intact)
    if (replaceScraped) {
      await db
        .delete(campusMaterials)
        .where(
          and(
            eq(campusMaterials.classId, classRow.id),
            like(campusMaterials.metadataJson, '%"source":"playwright"%')
          )
        );
    }

    if (materialsToInsert.length > 0) {
      await db.insert(campusMaterials).values(materialsToInsert);
    }

    await db
      .update(classes)
      .set({
        campusUrl: finalUrl,
        status: classRow.synthesizedMd ? classRow.status : "ingested",
        lastError: null,
        updatedAt: new Date(),
      })
      .where(eq(classes.id, classRow.id));

    return {
      ok: true,
      classId: classRow.id,
      requestedUrl: params.url,
      finalUrl,
      pageTitle,
      materialsSaved: materialsToInsert.length,
      pdfsExtracted,
      subpagesVisited,
      noticesFound,
      assignmentsFound,
      linksSaved,
      message: `Ingesta completada: ${materialsToInsert.length} elementos guardados (${pdfsExtracted} PDFs extraídos, ${subpagesVisited} subpáginas leídas).`,
    };
  } finally {
    await browser.close();
  }
}
