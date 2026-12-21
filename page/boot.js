(async () => {
  const message = document.getElementById("boot-message");
  const detail = document.getElementById("boot-detail");
  const retry = document.getElementById("boot-retry");
  retry.addEventListener("click", () => location.reload());

  function failure(text, extra = "") {
    message.textContent = text;
    detail.textContent = extra;
    retry.hidden = false;
  }

  let theme = "";
  let lang = "";
  let service = "";
  let port = 3498;
  let providerAction = "";

  try {
    const ready = await window.magpie?.ready;
    if (typeof ready?.dark === "boolean") theme = ready.dark ? "dark" : "light";
    if (typeof ready?.lang === "string") lang = ready.lang;
  } catch {}

  try {
    const value = window.magpie?.service;
    if (typeof value === "string" && /^https?:\/\//i.test(value)) service = value;
  } catch {}

  try {
    const options = await window.magpie?.options?.get?.();
    const candidate = Number(options?.port);
    if (Number.isInteger(candidate) && candidate >= 1 && candidate <= 65535) port = candidate;
  } catch {}

  try {
    window.magpie?.onAction?.((ev) => {
      if (ev?.provider?.id) providerAction = String(ev.provider.id);
    });
  } catch {}

  let target;
  if (service) {
    target = new URL(service);
    if (!target.pathname.endsWith("/")) target.pathname += "/";
  } else {
    const host = String(location.hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
    const local = host === "" || host === "localhost" || host.endsWith(".localhost") || host === "::1" || /^127\./.test(host);
    if (!local) {
      failure(
        "当前远程 Magpie 未提供插件服务转发，无法打开 ModelPulse。",
        "请使用支持 page.service 的 Magpie 版本或本机桌面端。"
      );
      return;
    }
    target = new URL(`http://127.0.0.1:${port}/`);
  }

  if (theme) target.searchParams.set("theme", theme);
  if (lang) target.searchParams.set("lang", lang);
  if (providerAction) target.searchParams.set("provider", providerAction);

  const timer = setTimeout(() => {
    failure(
      "ModelPulse 本地服务暂未响应，请确认插件宿主正在运行。",
      "点击下方按钮重试；此操作仅连接界面，不会触发任何模型调用。"
    );
  }, 6000);
  window.addEventListener("pagehide", () => clearTimeout(timer), { once: true });
  location.replace(target.href);
})().catch(() => {
  document.getElementById("boot-message").textContent = "无法读取 Magpie 插件环境，请重新打开页面。";
  document.getElementById("boot-retry").hidden = false;
});
