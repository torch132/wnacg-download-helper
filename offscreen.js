import { parseAlbumListHtml } from "./core.js";

// Chrome MV3 后台没有 DOMParser。HTML 只在惰性 template 中解析，不接入文档。
class InertAlbumParser {
  parseFromString(html) {
    const contents = html.replace(/<\/?template\b/giu, "&lt;template");
    const parsed = new DOMParser().parseFromString(`<template>${contents}</template>`, "text/html");
    return parsed.querySelector("template").content;
  }
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.type !== "WNACG_PARSE_SCAN_ALBUMS" || sender.id !== chrome.runtime.id ||
      sender.tab || (sender.url && sender.url !== chrome.runtime.getURL("background.js"))) return;
  try {
    respond({ albums: parseAlbumListHtml(message.html, { baseUrl: message.baseUrl, parserCtor: InertAlbumParser }) });
  } catch (error) {
    respond({ error: error.message || String(error) });
  }
});
