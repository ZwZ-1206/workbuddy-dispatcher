window.__ModuleLoader__.load({
  id: "dsh-workbuddy-dispatcher",
  factory: (require) => {
    const module = { exports: {} };
    const exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

    const React = require("react");
    const h = React.createElement;
    const { useState, useEffect, useCallback, useRef } = React;

    const TAB_ID = "dsh-workbuddy-dispatcher:console";
    const TAB_KIND = "workbuddy-console";

    function detectDshTheme() {
      try {
        const root = document.documentElement;
        // 1. Native DeepSeek Harness DOM theme contract (theme-presenter.ts / boot-theme.ts)
        if (document.body?.hasAttribute("data-ds-dark-theme")) return "dark";
        const scheme = String(root?.style?.colorScheme || (root ? getComputedStyle(root).colorScheme : "") || "").toLowerCase();
        if (scheme === "light" || scheme === "dark") return scheme;
        if (root?.hasAttribute("data-ds-theme-source")) return "light";
        // 2. Generic fallbacks
        const attr = String(root?.getAttribute("data-theme") || document.body?.getAttribute("data-theme") || "").toLowerCase();
        if (attr.includes("dark")) return "dark";
        if (attr.includes("light")) return "light";
        if (root?.classList?.contains("dark") || document.body?.classList?.contains("dark")) return "dark";
        if (root?.classList?.contains("light") || document.body?.classList?.contains("light")) return "light";
        for (const el of [document.body, root]) {
          if (!el) continue;
          const bg = getComputedStyle(el).backgroundColor || "";
          const m = bg.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)/i);
          if (!m) continue;
          const alpha = m[4] !== undefined ? Number(m[4]) : 1;
          if (Number.isFinite(alpha) && alpha <= 0.05) continue;
          const lum = (0.299 * Number(m[1]) + 0.587 * Number(m[2]) + 0.114 * Number(m[3])) / 255;
          return lum > 0.55 ? "light" : "dark";
        }
      } catch {}
      return "dark";
    }

    function getTargetOrigin(rawUrl) {
      try {
        return new URL(rawUrl).origin;
      } catch {
        return "*";
      }
    }

    function appendThemeParam(rawUrl, theme) {
      try {
        const u = new URL(rawUrl);
        u.searchParams.set("theme", theme);
        return u.toString();
      } catch {
        return rawUrl;
      }
    }

    function resolveInfoUrl() {
      try {
        return new URL("workbuddy-dispatcher/info", document.baseURI).toString();
      } catch {
        return "/workbuddy-dispatcher/info";
      }
    }

    function WorkBuddyIcon(size = 15) {
      return h(
        "svg",
        {
          width: size,
          height: size,
          viewBox: "0 0 24 24",
          fill: "none",
          stroke: "currentColor",
          strokeWidth: 1.9,
          strokeLinecap: "round",
          strokeLinejoin: "round",
          style: { flexShrink: 0, display: "block" }
        },
        h("rect", { x: 3, y: 4, width: 18, height: 13, rx: 3 }),
        h("path", { d: "M8 21h8" }),
        h("path", { d: "M12 17v4" }),
        h("circle", { cx: 9, cy: 10.5, r: 1.2, fill: "currentColor", stroke: "none" }),
        h("circle", { cx: 15, cy: 10.5, r: 1.2, fill: "currentColor", stroke: "none" })
      );
    }

    function WorkBuddyConsoleFrame({ minHeight = "100%" }) {
      const [info, setInfo] = useState({ loading: true, url: null, error: "" });
      const [reloadSeq, setReloadSeq] = useState(0);
      const [theme, setTheme] = useState(() => detectDshTheme());
      const iframeRef = useRef(null);
      const lastAuthRefreshAtRef = useRef(0);
      const targetOriginRef = useRef("*");

      useEffect(() => {
        targetOriginRef.current = info.url ? getTargetOrigin(info.url) : "*";
      }, [info.url]);

      const loadInfo = useCallback(async (forceRemountOnSameUrl = false) => {
        setInfo((prev) => ({ ...prev, loading: true, error: "" }));
        try {
          const res = await fetch(resolveInfoUrl(), { cache: "no-store" });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const data = await res.json();
          if (!data?.ok || !data?.url) {
            throw new Error("本地控制台尚未就绪（请确认未被 WB_DASHBOARD_PORT=0 禁用）");
          }
          const nextUrl = appendThemeParam(data.url, detectDshTheme());
          let sameUrl = false;
          setInfo((prev) => {
            sameUrl = prev.url === nextUrl;
            return { loading: false, url: nextUrl, error: "" };
          });
          if (forceRemountOnSameUrl && sameUrl) {
            setReloadSeq((n) => n + 1);
          }
        } catch (err) {
          setInfo({ loading: false, url: null, error: String(err?.message || err) });
        }
      }, []);

      useEffect(() => {
        loadInfo(false);
      }, [loadInfo]);

      useEffect(() => {
        const onMessage = (event) => {
          if (!iframeRef.current || event.source !== iframeRef.current.contentWindow) return;
          if (targetOriginRef.current !== "*" && event.origin !== targetOriginRef.current) return;
          if (event.data && typeof event.data === "object" && event.data.type === "wb-auth-expired") {
            const now = Date.now();
            if (now - lastAuthRefreshAtRef.current < 3000) return;
            lastAuthRefreshAtRef.current = now;
            loadInfo(true);
          }
        };
        window.addEventListener("message", onMessage);
        return () => window.removeEventListener("message", onMessage);
      }, [loadInfo]);

      useEffect(() => {
        const syncTheme = () => {
          const next = detectDshTheme();
          setTheme((prev) => (prev === next ? prev : next));
          try {
            iframeRef.current?.contentWindow?.postMessage({ type: "wb-theme", theme: next }, targetOriginRef.current);
          } catch {}
        };
        const observer = new MutationObserver(syncTheme);
        if (document.documentElement) {
          observer.observe(document.documentElement, {
            attributes: true,
            attributeFilter: ["class", "data-theme", "data-ds-theme-source", "style"]
          });
        }
        if (document.body) {
          observer.observe(document.body, {
            attributes: true,
            attributeFilter: ["class", "data-theme", "data-ds-dark-theme", "style"]
          });
        }
        return () => observer.disconnect();
      }, []);

      useEffect(() => {
        try {
          iframeRef.current?.contentWindow?.postMessage({ type: "wb-theme", theme }, targetOriginRef.current);
        } catch {}
      }, [theme]);

      if (info.loading && !info.url) {
        return h(
          "div",
          {
            style: {
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              height: "100%",
              minHeight,
              color: "var(--dsh-text-muted, #94a3b8)",
              fontSize: "13px"
            }
          },
          "正在连接 WorkBuddy 控制台..."
        );
      }

      if (!info.url) {
        return h(
          "div",
          {
            style: {
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              justifyContent: "center",
              gap: "10px",
              height: "100%",
              minHeight,
              padding: "20px",
              textAlign: "center",
              color: "var(--dsh-text-muted, #94a3b8)",
              fontSize: "13px"
            }
          },
          h("div", { style: { fontWeight: 600, color: "var(--dsh-text, #e2e8f0)" } }, "WorkBuddy 控制台未连接"),
          h("div", { style: { maxWidth: "340px", opacity: 0.85 } }, info.error || "服务启动中"),
          h(
            "button",
            {
              type: "button",
              onClick: () => loadInfo(true),
              style: {
                padding: "6px 14px",
                borderRadius: "8px",
                border: "1px solid rgba(148,163,184,0.3)",
                background: "rgba(99,102,241,0.16)",
                color: "inherit",
                cursor: "pointer"
              }
            },
            "重试连接"
          )
        );
      }

      return h(
        "div",
        {
          style: {
            position: "relative",
            width: "100%",
            height: "100%",
            minHeight,
            display: "flex",
            flexDirection: "column",
            overflow: "hidden"
          }
        },
        h("iframe", {
          ref: iframeRef,
          key: `${info.url}:${reloadSeq}`,
          src: info.url,
          onLoad: () => {
            try {
              iframeRef.current?.contentWindow?.postMessage({ type: "wb-theme", theme: detectDshTheme() }, targetOriginRef.current);
            } catch {}
          },
          title: "WorkBuddy 控制台",
          allow: "clipboard-read; clipboard-write",
          style: {
            width: "100%",
            height: "100%",
            flex: "1 1 auto",
            border: "0",
            display: "block",
            background: "transparent"
          }
        })
      );
    }

    function ConsoleTabTitle() {
      return h(
        "span",
        {
          style: {
            display: "inline-flex",
            alignItems: "center",
            gap: "6px",
            whiteSpace: "nowrap"
          }
        },
        WorkBuddyIcon(14),
        h("span", null, "WorkBuddy 控制台")
      );
    }

    function HeaderOpenButton({ ctx }) {
      const handleOpen = useCallback(() => {
        try {
          const sr = ctx.get("sidebarRight");
          if (sr && typeof sr.openTab === "function") {
            sr.openTab(TAB_KIND);
          }
        } catch {}
      }, [ctx]);

      return h(
        "button",
        {
          type: "button",
          onClick: handleOpen,
          title: "打开 WorkBuddy 控制台（离屏监工）",
          style: {
            display: "inline-flex",
            alignItems: "center",
            gap: "5px",
            height: "28px",
            padding: "0 9px",
            borderRadius: "7px",
            border: "1px solid rgba(148,163,184,0.22)",
            background: "transparent",
            color: "inherit",
            fontSize: "12px",
            cursor: "pointer"
          }
        },
        WorkBuddyIcon(14),
        h("span", null, "WorkBuddy")
      );
    }

    exports.name = "dsh-workbuddy-dispatcher";
    exports.inject = ["slots"];

    exports.apply = function apply(ctx) {
      // 1. Register native Right Sidebar tab + welcome guide card
      ctx.inject(["sidebarRightTabs", "slots"], (injected) => {
        const tabs = injected.get("sidebarRightTabs");
        if (!tabs) return;
        const disposers = [];
        try {
          disposers.push(
            tabs.register({
              id: TAB_ID,
              kind: TAB_KIND,
              keepMounted: true,
              priority: "extension",
              title: () => "WorkBuddy 控制台",
              guide: [
                {
                  id: TAB_KIND,
                  order: 35,
                  title: () => "WorkBuddy 控制台",
                  description: () => "零感子会话离屏监工、模型切换与每日签到"
                }
              ]
            })
          );

          disposers.push(
            injected.slots.inject("sidebar.right.pane.tab", () =>
              injected.slots.register(
                {
                  name: "sidebar.right.pane.tab",
                  key: TAB_ID
                },
                () => h(WorkBuddyConsoleFrame, { minHeight: "100%" })
              )
            )
          );

          disposers.push(
            injected.slots.inject("sidebar.right.pane.tab.title", () =>
              injected.slots.register(
                {
                  name: "sidebar.right.pane.tab.title",
                  key: TAB_ID
                },
                () => h(ConsoleTabTitle)
              )
            )
          );
        } catch {
          for (const d of disposers.reverse()) {
            try { d(); } catch {}
          }
        }
        return () => {
          for (const d of disposers.reverse()) {
            try { d(); } catch {}
          }
        };
      });

      // 2. Register quick-open button in conversation header
      ctx.inject(["slots"], (injected) => {
        return injected.slots.inject("conversation.session.header.utilities", () =>
          injected.slots.register(
            {
              name: "conversation.session.header.utilities",
              id: "dsh-workbuddy-dispatcher:open-console",
              order: 18,
              registrant: "dsh-workbuddy-dispatcher"
            },
            () => h(HeaderOpenButton, { ctx })
          )
        );
      });

      // 3. Also register a Settings section next to Plugin Market
      ctx.inject(["slots"], (injected) => {
        return injected.slots.inject("settings.section", () =>
          injected.slots.register(
            {
              name: "settings.section",
              id: "workbuddy-dispatcher",
              order: 45,
              label: () => "WorkBuddy 控制台"
            },
            () => h(WorkBuddyConsoleFrame, { minHeight: "76vh" })
          )
        );
      });
    };

    return module.exports;
  }
});
