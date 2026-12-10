import { BrowserWindow, shell } from "electron";

function openExternal(url: string) {
  void shell.openExternal(url).catch(error => console.error("打开外部链接失败", error));
}

export function keepAlterInWindow(win: BrowserWindow, origin: string | (() => string)) {
  const contents = win.webContents;
  const isAlter = (url: string) => URL.parse(url)?.origin === (typeof origin === "string" ? origin : origin());
  let originalUrl: string | undefined;
  let fallback: ReturnType<typeof setImmediate> | undefined;
  let child: BrowserWindow | undefined;

  function openChild(url: string) {
    if (child && !child.isDestroyed()) { child.focus(); return; }
    const auth = child = new BrowserWindow({
      parent: win, width: 640, height: 760, title: "连接账号",
      webPreferences: { session: contents.session, contextIsolation: true, sandbox: true },
    });
    const page = auth.webContents;
    let redirectedOut = false;
    page.setWindowOpenHandler(({ url }) => { openExternal(url); return { action: "deny" }; });
    page.on("will-navigate", event => {
      const current = URL.parse(page.getURL());
      if (isAlter(event.url) || (current && URL.parse(event.url)?.origin === current.origin)) return;
      event.preventDefault();
      openExternal(event.url);
    });
    page.on("will-redirect", event => {
      if (!event.isMainFrame || isAlter(event.url)) return;
      const protocol = URL.parse(event.url)?.protocol;
      // The provider can redirect through login endpoints before returning to Alter.
      if (protocol === "http:" || protocol === "https:") { redirectedOut = true; return; }
      event.preventDefault();
      openExternal(event.url);
    });
    page.on("did-navigate", (_, url, status) => {
      // Let the callback finish, and leave an error response visible if authorization failed.
      if (!redirectedOut || !isAlter(url) || status >= 400) return;
      auth.close();
      if (!win.isDestroyed()) contents.reload();
    });
    auth.on("closed", () => { if (child === auth) child = undefined; });
    void auth.loadURL(url).catch(error => {
      if (!auth.isDestroyed()) console.error("加载账号连接窗口失败", error);
    });
  }

  contents.setWindowOpenHandler(({ url }) => { openExternal(url); return { action: "deny" }; });
  contents.on("did-start-navigation", ({ url, isMainFrame, isSameDocument }) => {
    if (!isMainFrame || isSameDocument) return;
    if (fallback) clearImmediate(fallback);
    originalUrl = isAlter(url) ? url : undefined;
    if (originalUrl) return;
    // Programmatic navigations skip will-navigate. Give cancellable events first chance.
    fallback = setImmediate(() => {
      fallback = undefined;
      if (contents.isDestroyed()) return;
      contents.stop();
      openExternal(url);
    });
  });
  contents.on("will-navigate", event => {
    if (isAlter(event.url)) return;
    event.preventDefault();
    if (fallback) clearImmediate(fallback);
    openExternal(event.url);
  });
  contents.on("will-redirect", event => {
    if (!event.isMainFrame || isAlter(event.url)) return;
    event.preventDefault();
    if (fallback) clearImmediate(fallback);
    const protocol = URL.parse(event.url)?.protocol;
    if (originalUrl && (protocol === "http:" || protocol === "https:")) openChild(originalUrl);
    else openExternal(event.url);
  });
  win.on("closed", () => { if (child && !child.isDestroyed()) child.close(); });
}
