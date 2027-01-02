import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import "./globals.css";
import { ConfirmHost } from "@/components/ui";

export const metadata: Metadata = {
  title: "NEXUS OSINT v6.0 — منظومة الاستخبارات التكتيكية المتقدمة",
  description: "منصة OSINT التكتيكية: الخريطة التفاعلية بالصور المصغرة، الإجراءات الفورية، تحليل الخطاب الكامل، السِّيَر والتسلسل الزمني، وبصمة الوجه 128D.",
};

export const viewport: Viewport = { themeColor: "#030712" };

const SESSION_BRIDGE_SCRIPT = `(function(){
  try {
    var KEY = "nexus_session_tok";
    var cur = new URL(window.location.href);
    var qTok = cur.searchParams.get("_nst");
    if (qTok) {
      window.sessionStorage.setItem(KEY, qTok);
      cur.searchParams.delete("_nst");
      window.history.replaceState(null, "", cur.pathname + cur.search + cur.hash);
    }
    var origFetch = window.fetch;
    window.fetch = function(input, init) {
      try {
        var tok = window.sessionStorage.getItem(KEY);
        if (tok) {
          var reqUrl = typeof input === "string" ? input : (input instanceof URL ? input.href : (input && input.url) || "");
          var sameOrigin = reqUrl.startsWith("/") || reqUrl.startsWith(window.location.origin + "/");
          if (sameOrigin) {
            if (reqUrl.indexOf("/api/auth/logout") !== -1) {
              window.sessionStorage.removeItem(KEY);
            } else if (input instanceof Request) {
              var rh = new Headers(init && init.headers ? init.headers : input.headers);
              if (!rh.has("x-nexus-session")) rh.set("x-nexus-session", tok);
              input = new Request(input, Object.assign({}, init || {}, { headers: rh }));
              init = undefined;
            } else {
              init = Object.assign({}, init || {});
              var h = new Headers(init.headers || undefined);
              if (!h.has("x-nexus-session")) h.set("x-nexus-session", tok);
              init.headers = h;
            }
          }
        }
      } catch (e) {}
      return origFetch.call(this, input, init);
    };
    if (window.EventSource) {
      var OrigES = window.EventSource;
      var WrappedES = function(url, cfg) {
        try {
          var tok = window.sessionStorage.getItem(KEY);
          var s = String(url);
          if (tok && (s.startsWith("/") || s.startsWith(window.location.origin + "/")) && s.indexOf("_nst=") === -1) {
            s += (s.indexOf("?") === -1 ? "?" : "&") + "_nst=" + encodeURIComponent(tok);
            url = s;
          }
        } catch (e) {}
        return new OrigES(url, cfg);
      };
      WrappedES.prototype = OrigES.prototype;
      window.EventSource = WrappedES;
    }
    document.addEventListener("click", function(ev) {
      try {
        var a = ev.target && ev.target.closest ? ev.target.closest("a[href]") : null;
        if (!a) return;
        var href = a.getAttribute("href") || "";
        var tok = window.sessionStorage.getItem(KEY);
        if (!tok || !href.startsWith("/api/") || href.indexOf("_nst=") !== -1) return;
        a.setAttribute("href", href + (href.indexOf("?") === -1 ? "?" : "&") + "_nst=" + encodeURIComponent(tok));
      } catch (e) {}
    }, true);
  } catch (e) {}
})();`;

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="ar" dir="rtl">
      <head>
        <script dangerouslySetInnerHTML={{ __html: SESSION_BRIDGE_SCRIPT }} />
      </head>
      <body className="antialiased">
        {children}
        <ConfirmHost />
      </body>
    </html>
  );
}
