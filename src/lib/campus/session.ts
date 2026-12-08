import fs from "node:fs/promises";
import path from "node:path";
import { type Browser, type BrowserContext, chromium } from "playwright";
import { getCampusBaseUrl } from "@/lib/env";

export const AUTH_STATE_PATH = path.resolve(
  process.cwd(),
  "storage",
  "auth",
  "campus-state.json"
);

interface ActiveAuthBrowser {
  browser: Browser;
  context: BrowserContext;
  targetUrl: string;
  startedAt: number;
}

const globalForAuth = globalThis as unknown as {
  __ivancampusAuthSession?: ActiveAuthBrowser;
};

interface StorageStateShape {
  cookies?: Array<{ name: string; domain: string }>;
  origins?: Array<{ origin: string }>;
}

export interface CampusSessionStatus {
  hasSessionFile: boolean;
  updatedAt: string | null;
  cookieCount: number;
  originCount: number;
  authBrowserOpen: boolean;
  campusBaseUrl: string;
}

function isAuthUrl(urlStr: string): boolean {
  const lower = urlStr.toLowerCase();
  return (
    lower.includes("/login/") ||
    lower.includes("auth/saml") ||
    lower.includes("usuarios.unlp.edu.ar") ||
    lower.includes("/sso") ||
    lower.includes("/idp/")
  );
}

export async function readExistingStorageStatePath(): Promise<string | undefined> {
  try {
    await fs.access(AUTH_STATE_PATH);
    return AUTH_STATE_PATH;
  } catch {
    return undefined;
  }
}

export async function getCampusSessionStatus(): Promise<CampusSessionStatus> {
  let hasSessionFile = false;
  let updatedAt: string | null = null;
  let cookieCount = 0;
  let originCount = 0;

  try {
    const stat = await fs.stat(AUTH_STATE_PATH);
    const raw = await fs.readFile(AUTH_STATE_PATH, "utf8");
    const parsed = JSON.parse(raw) as StorageStateShape;
    hasSessionFile = true;
    updatedAt = stat.mtime.toISOString();
    cookieCount = Array.isArray(parsed.cookies) ? parsed.cookies.length : 0;
    originCount = Array.isArray(parsed.origins) ? parsed.origins.length : 0;
  } catch {
    hasSessionFile = false;
  }

  const active = globalForAuth.__ivancampusAuthSession;
  const authBrowserOpen = Boolean(active && active.browser.isConnected());

  return {
    hasSessionFile,
    updatedAt,
    cookieCount,
    originCount,
    authBrowserOpen,
    campusBaseUrl: getCampusBaseUrl(),
  };
}

export async function startCampusLoginSession(
  requestedUrl?: string
): Promise<{ started: true; targetUrl: string; alreadyOpen: boolean }> {
  const targetUrl =
    requestedUrl?.trim() ||
    getCampusBaseUrl() ||
    "https://www.asignaturas.ing.unlp.edu.ar/";

  const existing = globalForAuth.__ivancampusAuthSession;
  if (existing && existing.browser.isConnected()) {
    const pages = existing.context.pages();
    const page = pages[0] ?? (await existing.context.newPage());
    await page.bringToFront().catch(() => {});
    return { started: true, targetUrl: existing.targetUrl, alreadyOpen: true };
  }

  await fs.mkdir(path.dirname(AUTH_STATE_PATH), { recursive: true });
  const existingState = await readExistingStorageStatePath();

  const browser = await chromium.launch({
    headless: false,
  });

  const context = await browser.newContext(
    existingState ? { storageState: existingState } : {}
  );

  const page = await context.newPage();

  const sessionObj: ActiveAuthBrowser = {
    browser,
    context,
    targetUrl,
    startedAt: Date.now(),
  };
  globalForAuth.__ivancampusAuthSession = sessionObj;

  // Auto-persist storageState whenever user navigates onto campus after login/SSO
  page.on("load", async () => {
    try {
      const currentUrl = page.url();
      if (currentUrl.startsWith("http") && !isAuthUrl(currentUrl)) {
        await fs.mkdir(path.dirname(AUTH_STATE_PATH), { recursive: true });
        await context.storageState({ path: AUTH_STATE_PATH });
      }
    } catch {
      // Ignore errors if page/context is closing
    }
  });

  browser.on("disconnected", () => {
    if (globalForAuth.__ivancampusAuthSession?.browser === browser) {
      globalForAuth.__ivancampusAuthSession = undefined;
    }
  });

  await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 30000 });

  return { started: true, targetUrl, alreadyOpen: false };
}

export async function saveAndCloseCampusLoginSession(): Promise<CampusSessionStatus> {
  const active = globalForAuth.__ivancampusAuthSession;
  if (active && active.browser.isConnected()) {
    await fs.mkdir(path.dirname(AUTH_STATE_PATH), { recursive: true });
    await active.context.storageState({ path: AUTH_STATE_PATH });
    await active.browser.close().catch(() => {});
    globalForAuth.__ivancampusAuthSession = undefined;
  }
  return getCampusSessionStatus();
}

export async function clearCampusSession(): Promise<CampusSessionStatus> {
  const active = globalForAuth.__ivancampusAuthSession;
  if (active && active.browser.isConnected()) {
    await active.browser.close().catch(() => {});
    globalForAuth.__ivancampusAuthSession = undefined;
  }

  try {
    await fs.unlink(AUTH_STATE_PATH);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }

  return getCampusSessionStatus();
}

export async function verifyCampusSession(requestedUrl?: string): Promise<{
  reachable: boolean;
  authenticated: boolean;
  finalUrl: string;
  pageTitle: string;
  hint: string;
}> {
  const targetUrl =
    requestedUrl?.trim() ||
    getCampusBaseUrl() ||
    "https://www.asignaturas.ing.unlp.edu.ar/";

  const statePath = await readExistingStorageStatePath();
  const browser = await chromium.launch({ headless: true });

  try {
    const context = await browser.newContext(
      statePath ? { storageState: statePath } : {}
    );
    const page = await context.newPage();
    await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForTimeout(800);

    const finalUrl = page.url();
    const pageTitle = await page.title();

    const authCheck = await page.evaluate(() => {
      const bodyText = (document.body?.innerText || "").toLowerCase();
      const hasGuestBanner =
        bodyText.includes("usted no se ha identificado") ||
        bodyText.includes("you are not logged in");
      const hasUserMenu = Boolean(
        document.querySelector(
          ".usermenu .usertext, [data-userid]:not([data-userid='0']), #action-menu-toggle-1, .logininfo a[href*='user/profile']"
        )
      );
      const hasPasswordInput = Boolean(
        document.querySelector("input[type='password']")
      );
      return { hasGuestBanner, hasUserMenu, hasPasswordInput };
    });

    const redirectedToLogin = isAuthUrl(finalUrl);
    const authenticated =
      !redirectedToLogin &&
      !authCheck.hasGuestBanner &&
      (authCheck.hasUserMenu || !authCheck.hasPasswordInput);

    let hint = "Sesión verificada.";
    if (redirectedToLogin || authCheck.hasGuestBanner) {
      hint =
        "El campus muestra sesión de invitado o formulario de acceso. Usa 'Abrir navegador para iniciar sesión' para guardar tus cookies.";
    } else if (!statePath) {
      hint =
        "Página accesible públicamente sin archivo de sesión guardado (solo contenido público).";
    }

    return {
      reachable: true,
      authenticated,
      finalUrl,
      pageTitle,
      hint,
    };
  } finally {
    await browser.close();
  }
}
