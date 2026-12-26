"use strict";

const CACHE_NAME = "torquedesk-shell-v28";
const APP_SHELL = ["/", "/index.html", "/styles.css", "/inventory-data.js", "/tax-rules.js", "/barcode-detector-ponyfill.js", "/zxing_reader.wasm", "/app.js", "/manifest.json"];

self.addEventListener("install", function (event) {
  event.waitUntil(caches.open(CACHE_NAME).then(function (cache) {
    return cache.addAll(APP_SHELL);
  }));
  self.skipWaiting();
});

self.addEventListener("activate", function (event) {
  event.waitUntil(caches.keys().then(function (keys) {
    const oldCaches = keys.filter(function (key) {
      return key !== CACHE_NAME && key.indexOf("torquedesk-shell-") === 0;
    });
    return Promise.all(oldCaches.map(function (key) { return caches.delete(key); }));
  }).then(function () { return self.clients.claim(); }));
});

self.addEventListener("fetch", function (event) {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin || url.pathname.indexOf("/api/") === 0) return;
  if (request.mode === "navigate") {
    event.respondWith(fetch(request).then(function (response) {
      const copy = response.clone();
      caches.open(CACHE_NAME).then(function (cache) { cache.put("/index.html", copy); });
      return response;
    }).catch(function () { return caches.match("/index.html"); }));
    return;
  }
  event.respondWith(fetch(request).then(function (response) {
    if (response.ok) {
      const copy = response.clone();
      caches.open(CACHE_NAME).then(function (cache) { cache.put(request, copy); });
    }
    return response;
  }).catch(function () { return caches.match(request); }));
});
