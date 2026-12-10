export type BrowserPage = { url?: string; title?: string; tab?: string; noTabs?: true };

const actionLabels: Readonly<Record<string, string>> = {
  open: "已打开页面", navigate: "已打开页面", navigate_back: "已返回上一页", navigate_forward: "已前往下一页",
  reload: "已重新加载页面", click: "已点击", mouse_click_xy: "已点击", hover: "已悬停", mouse_move_xy: "已移动鼠标",
  drag: "已拖动", mouse_drag_xy: "已拖动", drop: "已投放文件", mouse_down: "已按下鼠标", mouse_up: "已松开鼠标",
  type: "已输入文本", fill: "已填写输入框", fill_form: "已填写表单", press: "已按键", press_key: "已按键",
  press_sequentially: "已逐键输入", keydown: "已按下键", keyup: "已松开键", select_option: "已选择选项",
  check: "已勾选", uncheck: "已取消勾选", file_upload: "已选择上传文件", handle_dialog: "已处理对话框",
  scroll: "已滚动页面", mouse_wheel: "已滚动页面", resize: "已调整窗口大小", close: "浏览器已关闭",
  handoff: "用户已归还浏览器控制权", emulate_media: "已更新媒体模拟设置",
  wait_for: "已完成等待", run_code_unsafe: "已运行浏览器脚本", evaluate: "已执行 JavaScript",
  console_clear: "已清空控制台", network_clear: "已清空网络记录", network_state_set: "已更新网络设置",
  route: "已设置请求拦截", unroute: "已解除请求拦截", resume: "已继续执行",
  highlight: "已高亮元素", hide_highlight: "已移除高亮",
  cookie_set: "已设置 Cookie", cookie_delete: "已删除 Cookie", cookie_clear: "已清除 Cookie",
  set_storage_state: "已更新浏览器存储",
  localstorage_set: "已写入本地存储", localstorage_delete: "已删除本地存储项", localstorage_clear: "已清除本地存储",
  sessionstorage_set: "已写入会话存储", sessionstorage_delete: "已删除会话存储项", sessionstorage_clear: "已清除会话存储",
};

function compact(value: string | undefined, limit: number) {
  const line = value?.replace(/[\s\p{Cc}]+/gu, " ").trim();
  return line && line.length > limit ? line.slice(0, limit - 1) + "…" : line;
}

function targetLabel(...values: unknown[]) {
  for (const value of values) {
    const label = typeof value === "string" && compact(value, 95);
    if (label) return label;
  }
}

function tabLabel(action: unknown, count?: number) {
  switch (action) {
    case "new": return "已新建标签页";
    case "close": return "已关闭标签页";
    case "select": return "已切换标签页";
    case "list": return count === undefined ? "已查看标签页" : "已列出 " + count + " 个标签页";
    default: return "已处理标签页";
  }
}

export function actionLabel(tool: string, args: Record<string, unknown>, tabCount?: number) {
  const name = tool.slice("browser_".length);
  if (name === "tabs") return tabLabel(args.action, tabCount);
  if (name === "handle_dialog") return args.accept === true ? "已接受对话框" : "已取消对话框";
  if (name === "file_upload") return Array.isArray(args.paths) ? "已选择 " + args.paths.length + " 个上传文件" : "已关闭文件选择器";
  if (name === "fill_form" && Array.isArray(args.fields)) return "已填写 " + args.fields.length + " 个表单字段";
  if (["press", "press_key", "keydown", "keyup"].includes(name) && typeof args.key === "string") {
    return actionLabels[name] + " " + compact(args.key, 45);
  }
  if (name === "drag") {
    const start = targetLabel(args.startElement, args.startTarget, args.startRef);
    const end = targetLabel(args.endElement, args.endTarget, args.endRef);
    if (start && end) return "已将 " + start + " 拖到 " + end;
  }
  const target = targetLabel(args.element, args.target, args.ref);
  if (target) {
    switch (name) {
      case "type": case "fill": case "press_sequentially": return "已在 " + target + " 输入文本";
      case "hover": return "已在 " + target + " 上悬停";
      case "select_option": return "已在 " + target + " 选择选项";
      case "evaluate": return "已在 " + target + " 执行 JavaScript";
    }
  }
  return Object.hasOwn(actionLabels, name) ? actionLabels[name] + (target ? " " + target : "") : undefined;
}

export function actionSummary(action: string, page: BrowserPage, outcome?: string) {
  const title = compact(page.title, 95);
  const url = compact(page.url, 240);
  const destination = title && url ? title + "（" + url + "）" : title || url;
  const current = page.tab !== undefined ? "当前标签页 " + page.tab + (destination ? "：" + destination : "") :
    destination ? "当前页面：" + destination : page.noTabs ? "当前没有打开的标签页" : undefined;
  const summary = [action, current, compact(outcome, 175)].filter(Boolean).join("；");
  return /[.!?。！？]$/.test(summary) ? summary : summary + "。";
}

// Match Playwright's wrapper headings without treating arbitrary headings in returned text as sections.
const wrapper = "^### (?:Error|Result|Ran Playwright code|Open tabs|Page|Current tab|Modal state|WebMCP tools|Snapshot|Events|Paused)[ \\t]*\\r?$";

function section(text: string, name: string) {
  const start = new RegExp("^### " + name + "[ \\t]*\\r?$", "m").exec(text);
  return start ? text.slice(start.index + start[0].length).replace(/^\n/, "").split(new RegExp(wrapper, "m"), 1)[0]!.trimEnd() : "";
}

export function playwrightReadOutput(text: string) {
  return text.replace(new RegExp(wrapper + "\\n?", "gm"), "");
}

export function playwrightReceipt(text: string, tabsTool: boolean) {
  // Page metadata is rendered before the snapshot. Snapshot text is external page data.
  const header = text.split(/^### Snapshot\r?$/m, 1)[0]!;
  const page = section(header, "Page") || section(header, "Current tab");
  const result = section(header, "Result");
  const tabs = section(header, "Open tabs") || (tabsTool ? result : "");
  const current = /^- (\d+): \(current\) \[(.*)\]\((.+)\)(?: \[[^\r\n]*\])?$/m.exec(tabs);
  const noTabs = /^No open tabs\./.test(tabs);
  const dialog = /^- \[([\s\S]*?)\]: can be handled by browser_handle_dialog\b/m.exec(section(header, "Modal state"))?.[1];
  const dialogMessage = dialog && (/dialog with message "([\s\S]*)"$/.exec(dialog)?.[1] ?? dialog);
  const http = /^- HTTP status: (.+)$/m.exec(page)?.[1];
  return {
    page: {
      url: /^- Page URL: (.+)$/m.exec(page)?.[1] ?? current?.[3],
      title: /^- Page Title: (.+)$/m.exec(page)?.[1] ?? current?.[2],
      tab: current?.[1], ...(noTabs && { noTabs: true as const }),
    },
    tabCount: tabs ? [...tabs.matchAll(/^- \d+:/gm)].length : undefined,
    error: section(header, "Error"),
    result,
    notice: dialogMessage ? "出现对话框：" + dialogMessage : http ? "HTTP " + http : undefined,
  };
}

export function linkedSnapshot(text: string, files: readonly string[]) {
  const path = /^### Snapshot\r?\n- \[Snapshot\]\(([^\r\n]+)\)\r?$/m.exec(text)?.[1];
  return path && files.includes(path) ? path : undefined;
}
