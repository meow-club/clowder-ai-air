// Strip our ticket before desktopBridge reads its independent fragment.
function takeTicket(): string {
  if (typeof window === "undefined" || !window.location?.hash) return "";
  const parts = new URLSearchParams(window.location.hash.slice(1));
  const ticket = parts.get("clowder_login");
  if (!ticket) return "";
  parts.delete("clowder_login");
  const rest = parts.toString();
  window.history.replaceState(null, "", window.location.pathname + window.location.search + (rest ? "#" + rest : ""));
  return ticket;
}

let ticket = takeTicket();
let csrf = "";

export function csrfHeaders(method = "GET"): Record<string, string> {
  return csrf && !["GET", "HEAD"].includes(method.toUpperCase()) ? { "X-Clowder-CSRF": csrf } : {};
}

async function authenticate(headers?: Record<string, string>): Promise<boolean> {
  try {
    const res = await fetch(headers ? "/api/v1/auth/bootstrap" : "/api/v1/auth/session", {
      method: headers ? "POST" : "GET", headers, credentials: "same-origin", redirect: "error", cache: "no-store",
    });
    if (!res.ok) return false;
    csrf = (await res.json()).csrf;
    return !!csrf;
  } catch {
    return false;
  }
}

export async function startSession(): Promise<void> {
  if (ticket) {
    const once = ticket;
    ticket = "";
    if (await authenticate({ "X-Clowder-Bootstrap": once })) return;
  }
  if (await authenticate()) return;

  // A manually opened tab has no proof of ownership. Never put credentials in
  // localStorage, the query string, or a client-error report.
  const root = document.getElementById("root")!;
  root.innerHTML = `<main style="margin:15vh auto;max-width:28rem;padding:2rem">
    <h1>连接本机工作台</h1>
    <p>请从桌面端打开，或运行 <code>clowder start</code> 获取一次性登录链接。</p>
    <form><label>也可输入数据目录中 session.token 的内容
      <input style="display:block;width:100%;margin:1rem 0;padding:.65rem" type="password" autocomplete="off" required>
    </label><button type="submit">连接</button><p role="alert"></p></form></main>`;
  await new Promise<void>(resolve => {
    const form = root.querySelector("form")!;
    form.onsubmit = async event => {
      event.preventDefault();
      const field = form.querySelector("input")!;
      const secret = field.value.trim();
      field.value = "";
      if (await authenticate({ Authorization: "Bearer " + secret })) resolve();
      else form.querySelector("[role=alert]")!.textContent = "连接失败，请确认服务已启动并使用本次启动生成的令牌。";
    };
  });
}
