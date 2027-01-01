import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  allowedDevOrigins: ["*.e2b.app"],
  serverExternalPackages: [
    "exifr",
    "pg",
    "sharp",
    "@sparticuz/chromium",
    "puppeteer-core",
    "@vladmandic/face-api",
    "@tensorflow/tfjs",
    "@tensorflow/tfjs-core",
    "@tensorflow/tfjs-backend-wasm",
  ],
  // ملفات تُقرأ وقت التشغيل لا عبر import: الوصفات (الدليل المضمّن) + محرك MCP + نماذج الذكاء البيومتري للوجوه WASM
  outputFileTracingIncludes: {
    "/help": ["./runbooks/**/*"],
    "/api/investigations": ["./vendor/osint-mcp-server.mjs", "./node_modules/@vladmandic/face-api/model/**/*", "./node_modules/@tensorflow/tfjs-backend-wasm/dist/*.wasm"],
    "/api/investigations/*/continue": ["./vendor/osint-mcp-server.mjs", "./node_modules/@vladmandic/face-api/model/**/*", "./node_modules/@tensorflow/tfjs-backend-wasm/dist/*.wasm"],
    "/api/investigations/*/entities/*": ["./vendor/osint-mcp-server.mjs", "./node_modules/@vladmandic/face-api/model/**/*", "./node_modules/@tensorflow/tfjs-backend-wasm/dist/*.wasm"],
    "/api/faces/**/*": ["./node_modules/@vladmandic/face-api/model/**/*", "./node_modules/@tensorflow/tfjs-backend-wasm/dist/*.wasm"],
    "/api/tools/**/*": ["./vendor/osint-mcp-server.mjs", "./node_modules/@vladmandic/face-api/model/**/*", "./node_modules/@tensorflow/tfjs-backend-wasm/dist/*.wasm"],
    // توليد PDF داخل الخادم: Chromium المضغوط + الخطوط العربية/الرموز
    "/api/investigations/*/report": ["./node_modules/@sparticuz/chromium/bin/**/*", "./assets/fonts/**/*"],
  },
  outputFileTracingExcludes: {
    "*": ["./.venv/**/*", "./vendor/tools/**/*", "./node_modules/@embedded-postgres/**/*", "./node_modules/embedded-postgres/**/*", "./project.zip"],
  },
};

export default nextConfig;
