// 未定義名（import漏れ・関数名の書き間違い）を捕まえるための最小設定。
// 実行環境はブラウザ＋Tampermonkeyなので、そのグローバルだけを宣言する。
export default [
  {
    files: ["TwitchCommentOverlay.user.js"],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: "script",
      globals: {
        // ブラウザ標準
        AbortSignal: "readonly",
        CSS: "readonly",
        Element: "readonly",
        FormData: "readonly",
        MutationObserver: "readonly",
        WebSocket: "readonly",
        cancelAnimationFrame: "readonly",
        clearInterval: "readonly",
        clearTimeout: "readonly",
        console: "readonly",
        document: "readonly",
        fetch: "readonly",
        location: "readonly",
        performance: "readonly",
        requestAnimationFrame: "readonly",
        setInterval: "readonly",
        setTimeout: "readonly",
        window: "readonly",
        // Tampermonkey（@grant で宣言したもの）
        GM_getValue: "readonly",
        GM_registerMenuCommand: "readonly",
        GM_setValue: "readonly",
        GM_xmlhttpRequest: "readonly",
      },
    },
    rules: {
      "no-undef": "error",
      "no-unused-vars": ["error", { args: "after-used" }],
    },
  },
];
