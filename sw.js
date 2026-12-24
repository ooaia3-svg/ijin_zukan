const CACHE_NAME = "yoshitsune-v1-shell-r5";
const NETWORK_TIMEOUT_MS = 2800;

const ASSETS = [
  "./",
  "./index.html",
  "./manifest.webmanifest",
  "./styles/app.css",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./js/schema.js",
  "./js/zip_reader.js",
  "./js/storage.js",
  "./js/audio_player.js",
  "./js/sfx.js",
  "./js/battle_engine.js",
  "./js/ui_home.js",
  "./js/ui_detail.js",
  "./js/ui_select.js",
  "./js/ui_battle.js",
  "./js/app.js",
];

function isNetworkFirstRequest(request, url) {
  if (request.mode === "navigate") {
    return true;
  }
  const dest = request.destination;
  if (dest === "document" || dest === "script" || dest === "style") {
    return true;
  }
  const pathname = url.pathname.toLowerCase();
  return (
    pathname.endsWith("/") ||
    pathname.endsWith(".html") ||
    pathname.endsWith(".js") ||
    pathname.endsWith(".css") ||
    pathname.endsWith(".webmanifest")
  );
}

async function networkFirst(request) {
  const controller =
    typeof AbortController === "function" ? new AbortController() : null;
  const timerId = controller
    ? setTimeout(() => controller.abort(), NETWORK_TIMEOUT_MS)
    : null;
  try {
    const response = controller
      ? await fetch(request, { signal: controller.signal })
      : await fetch(request);
    if (response && response.ok && response.type === "basic") {
      const cache = await caches.open(CACHE_NAME);
      await cache.put(request, response.clone());
    }
    return response;
  } catch (_) {
    const cached = await caches.match(request);
    if (cached) {
      return cached;
    }
    if (request.mode === "navigate") {
      const fallback = await caches.match("./index.html");
      if (fallback) {
        return fallback;
      }
    }
    return Response.error();
  } finally {
    if (timerId !== null) {
      clearTimeout(timerId);
    }
  }
}

async function cacheFirst(request) {
  const cached = await caches.match(request);
  if (cached) {
    return cached;
  }
  try {
    const response = await fetch(request);
    if (response && response.ok && response.type === "basic") {
      const cache = await caches.open(CACHE_NAME);
      await cache.put(request, response.clone());
    }
    return response;
  } catch (_) {
    return Response.error();
  }
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS))
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key !== CACHE_NAME)
            .map((key) => caches.delete(key))
        )
      )
  );
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") {
    return;
  }
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) {
    return;
  }

  if (isNetworkFirstRequest(event.request, url)) {
    event.respondWith(networkFirst(event.request));
  } else {
    event.respondWith(cacheFirst(event.request));
  }
});
