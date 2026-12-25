package com.splayer.next.plugins.quickjs

/**
 * QuickJS 插件沙箱运行时启动脚本
 *
 * 注入浏览器最小兼容全局、`Buffer` 垫片、`splayer.*` 宿主 API 包装、
 * `splayer.utils` / `lx.utils`（桥接至原生 [PluginCryptoBridge]）以及完整 `lx-shim` 兼容层，
 * 并屏蔽 `fetch` / `XMLHttpRequest` / `WebSocket` / `Worker` 等危险入口
 */
internal object NativePluginBootstrapJs {
    val SOURCE: String = """
(() => {
  "use strict";
  const bridge = globalThis.__splayerHostBridge;
  const cryptoBridge = globalThis.__splayerNativeCrypto;
  const g = globalThis;
  g.window = g;

  const blocked = (name) => () => {
    const err = new Error(name + " is not available in the sandbox");
    err.code = "PLUGIN_PERMISSION_DENIED";
    throw err;
  };
  for (const name of [
    "fetch",
    "XMLHttpRequest",
    "WebSocket",
    "WebSocketStream",
    "WebTransport",
    "EventSource",
    "importScripts",
    "postMessage",
    "Worker",
    "SharedWorker",
    "BroadcastChannel",
    "indexedDB",
    "caches"
  ]) {
    try {
      Object.defineProperty(g, name, {
        value: blocked(name),
        writable: false,
        enumerable: false,
        configurable: false
      });
    } catch (_) {
      g[name] = blocked(name);
    }
  }

  const formatLogArg = (value, depth = 0) => {
    if (value === null) return "null";
    if (value === undefined) return "undefined";
    const t = typeof value;
    if (t === "string" || t === "number" || t === "boolean") return String(value);
    if (t === "function") return "[function " + (value.name || "anonymous") + "]";
    if (depth >= 2) return "[object]";
    if (value instanceof Error) return value.name + ": " + value.message;
    try {
      return JSON.stringify(value);
    } catch (_) {
      return String(value);
    }
  };
  const emitLog = (level, args) => {
    bridge.log(level, args.map((a) => formatLogArg(a)).join(" "));
  };
  g.console = {
    log: (...args) => emitLog("info", args),
    info: (...args) => emitLog("info", args),
    debug: (...args) => emitLog("debug", args),
    trace: (...args) => emitLog("debug", args),
    warn: (...args) => emitLog("warn", args),
    error: (...args) => emitLog("error", args),
    group: (...args) => emitLog("info", args),
    groupCollapsed: (...args) => emitLog("info", args),
    groupEnd: () => {},
    table: (...args) => emitLog("info", args),
    dir: (...args) => emitLog("info", args),
    clear: () => {},
    time: () => {},
    timeEnd: () => {},
    timeLog: () => {},
    count: () => {},
    countReset: () => {},
    assert: (cond, ...args) => { if (!cond) emitLog("error", args); }
  };

  const B64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const bytesToBase64 = (bytes) => {
    const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    let out = "";
    for (let i = 0; i < arr.length; i += 3) {
      const a = arr[i];
      const b = i + 1 < arr.length ? arr[i + 1] : 0;
      const c = i + 2 < arr.length ? arr[i + 2] : 0;
      const triple = (a << 16) | (b << 8) | c;
      out += B64_CHARS[(triple >> 18) & 63];
      out += B64_CHARS[(triple >> 12) & 63];
      out += i + 1 < arr.length ? B64_CHARS[(triple >> 6) & 63] : "=";
      out += i + 2 < arr.length ? B64_CHARS[triple & 63] : "=";
    }
    return out;
  };
  const base64ToBytes = (str) => {
    const clean = String(str || "").replace(/\s+/g, "").replace(/=+$/, "");
    const len = Math.floor((clean.length * 3) / 4);
    const out = new Uint8Array(len);
    let p = 0;
    for (let i = 0; i < clean.length; i += 4) {
      const a = B64_CHARS.indexOf(clean[i]);
      const b = B64_CHARS.indexOf(clean[i + 1]);
      const c = i + 2 < clean.length ? B64_CHARS.indexOf(clean[i + 2]) : -1;
      const d = i + 3 < clean.length ? B64_CHARS.indexOf(clean[i + 3]) : -1;
      if (a < 0 || b < 0) break;
      out[p++] = (a << 2) | (b >> 4);
      if (c >= 0 && p < len) out[p++] = ((b & 15) << 4) | (c >> 2);
      if (d >= 0 && p < len) out[p++] = ((c & 3) << 6) | d;
    }
    return p === len ? out : out.subarray(0, p);
  };
  const utf8Encode = (str) => {
    const s = String(str ?? "");
    const bytes = [];
    for (let i = 0; i < s.length; i++) {
      let code = s.charCodeAt(i);
      if (code < 0x80) {
        bytes.push(code);
      } else if (code < 0x800) {
        bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
      } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < s.length) {
        const next = s.charCodeAt(++i);
        code = 0x10000 + (((code - 0xd800) << 10) | (next - 0xdc00));
        bytes.push(
          0xf0 | (code >> 18),
          0x80 | ((code >> 12) & 0x3f),
          0x80 | ((code >> 6) & 0x3f),
          0x80 | (code & 0x3f)
        );
      } else {
        bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
      }
    }
    return new Uint8Array(bytes);
  };
  const utf8Decode = (bytes) => {
    const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
    let out = "";
    let i = 0;
    while (i < arr.length) {
      const b0 = arr[i++];
      if (b0 < 0x80) {
        out += String.fromCharCode(b0);
      } else if ((b0 & 0xe0) === 0xc0 && i < arr.length) {
        out += String.fromCharCode(((b0 & 0x1f) << 6) | (arr[i++] & 0x3f));
      } else if ((b0 & 0xf0) === 0xe0 && i + 1 < arr.length) {
        out += String.fromCharCode(((b0 & 0x0f) << 12) | ((arr[i++] & 0x3f) << 6) | (arr[i++] & 0x3f));
      } else if ((b0 & 0xf8) === 0xf0 && i + 2 < arr.length) {
        const cp =
          ((b0 & 0x07) << 18) |
          ((arr[i++] & 0x3f) << 12) |
          ((arr[i++] & 0x3f) << 6) |
          (arr[i++] & 0x3f);
        const offset = cp - 0x10000;
        out += String.fromCharCode(0xd800 + (offset >> 10), 0xdc00 + (offset & 0x3ff));
      } else {
        out += "\ufffd";
      }
    }
    return out;
  };
  const hexEncode = (bytes) => {
    const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    let out = "";
    for (let i = 0; i < arr.length; i++) out += arr[i].toString(16).padStart(2, "0");
    return out;
  };
  const hexDecode = (str) => {
    const clean = String(str || "").replace(/\s+/g, "");
    const out = new Uint8Array(Math.floor(clean.length / 2));
    for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16) || 0;
    return out;
  };
  const latin1Encode = (str) => {
    const s = String(str ?? "");
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
    return out;
  };
  const latin1Decode = (bytes) => {
    const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    let out = "";
    for (let i = 0; i < arr.length; i++) out += String.fromCharCode(arr[i]);
    return out;
  };

  class PluginBuffer extends Uint8Array {
    toString(encoding = "utf-8", start = 0, end = this.length) {
      const slice = start === 0 && end === this.length ? this : this.subarray(start, end);
      const enc = String(encoding || "utf-8").toLowerCase();
      if (enc === "base64") return bytesToBase64(slice);
      if (enc === "hex") return hexEncode(slice);
      if (enc === "latin1" || enc === "binary") return latin1Decode(slice);
      return utf8Decode(slice);
    }
    slice(start, end) {
      return new PluginBuffer(super.subarray(start, end));
    }
    subarray(start, end) {
      return new PluginBuffer(super.subarray(start, end));
    }
  }
  const toBytes = (input, encoding = "utf-8") => {
    if (input instanceof Uint8Array) return input;
    if (input instanceof ArrayBuffer) return new Uint8Array(input);
    if (ArrayBuffer.isView(input)) {
      return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    }
    if (Array.isArray(input)) return Uint8Array.from(input);
    if (typeof input === "string") {
      const enc = String(encoding || "utf-8").toLowerCase();
      if (enc === "base64") return base64ToBytes(input);
      if (enc === "hex") return hexDecode(input);
      if (enc === "latin1" || enc === "binary") return latin1Encode(input);
      return utf8Encode(input);
    }
    return new Uint8Array(0);
  };
  const BufferApi = {
    from(input, encoding = "utf-8") {
      return new PluginBuffer(toBytes(input, encoding));
    },
    alloc(size, fill = 0) {
      const buf = new PluginBuffer(Math.max(0, Number(size) || 0));
      if (fill !== 0) buf.fill(Number(fill) & 0xff);
      return buf;
    },
    allocUnsafe(size) {
      return new PluginBuffer(Math.max(0, Number(size) || 0));
    },
    isBuffer(value) {
      return value instanceof PluginBuffer;
    },
    concat(list, totalLength) {
      const arr = Array.isArray(list) ? list : [];
      const total =
        typeof totalLength === "number"
          ? totalLength
          : arr.reduce((sum, item) => sum + (item?.byteLength ?? item?.length ?? 0), 0);
      const out = new PluginBuffer(total);
      let offset = 0;
      for (const item of arr) {
        const bytes = toBytes(item);
        const take = Math.min(bytes.length, total - offset);
        if (take <= 0) break;
        out.set(bytes.subarray(0, take), offset);
        offset += take;
      }
      return out;
    }
  };
  g.Buffer = BufferApi;

  if (typeof g.btoa === "undefined") {
    g.btoa = (s) => bytesToBase64(latin1Encode(s));
  }
  if (typeof g.atob === "undefined") {
    g.atob = (s) => latin1Decode(base64ToBytes(s));
  }
  if (typeof g.TextEncoder === "undefined") {
    g.TextEncoder = class TextEncoder {
      encode(input = "") { return utf8Encode(input); }
    };
  }
  if (typeof g.TextDecoder === "undefined") {
    g.TextDecoder = class TextDecoder {
      decode(input) { return input ? utf8Decode(toBytes(input)) : ""; }
    };
  }
  if (typeof g.URLSearchParams === "undefined") {
    g.URLSearchParams = class URLSearchParams {
      constructor(init) {
        this._entries = [];
        if (typeof init === "string") {
          const clean = init.replace(/^\?/, "");
          if (clean) {
            for (const pair of clean.split("&")) {
              if (!pair) continue;
              const idx = pair.indexOf("=");
              const k = idx >= 0 ? pair.slice(0, idx) : pair;
              const v = idx >= 0 ? pair.slice(idx + 1) : "";
              this._entries.push([
                decodeURIComponent(k.replace(/\+/g, " ")),
                decodeURIComponent(v.replace(/\+/g, " "))
              ]);
            }
          }
        } else if (init && typeof init === "object") {
          for (const [k, v] of Object.entries(init)) {
            this._entries.push([String(k), String(v)]);
          }
        }
      }
      append(k, v) { this._entries.push([String(k), String(v)]); }
      set(k, v) {
        const key = String(k);
        this._entries = this._entries.filter(([ek]) => ek !== key);
        this._entries.push([key, String(v)]);
      }
      get(k) {
        const key = String(k);
        const hit = this._entries.find(([ek]) => ek === key);
        return hit ? hit[1] : null;
      }
      has(k) { return this.get(k) !== null; }
      delete(k) {
        const key = String(k);
        this._entries = this._entries.filter(([ek]) => ek !== key);
      }
      toString() {
        return this._entries
          .map(([k, v]) => encodeURIComponent(k) + "=" + encodeURIComponent(v))
          .join("&");
      }
      entries() { return this._entries[Symbol.iterator](); }
      [Symbol.iterator]() { return this.entries(); }
    };
  }
  if (typeof g.URL === "undefined") {
    g.URL = class URL {
      constructor(input, base) {
        let raw = String(input ?? "");
        if (base && !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) {
          const b = String(base);
          const m = /^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\/?#]+)/.exec(b);
          raw = raw.startsWith("/") ? (m ? m[1] + raw : raw) : b.replace(/[^\/]*$/, "") + raw;
        }
        const match = /^(https?:)\/\/([^\/:?#]+)(?::(\d+))?([^?#]*)(\?[^#]*)?(#.*)?$/i.exec(raw);
        if (!match) throw new TypeError("Invalid URL: " + input);
        this.protocol = match[1].toLowerCase();
        this.hostname = match[2];
        this.port = match[3] || "";
        this.host = this.port ? this.hostname + ":" + this.port : this.hostname;
        this.pathname = match[4] || "/";
        this.hash = match[6] || "";
        this.origin = this.protocol + "//" + this.host;
        this.searchParams = new URLSearchParams(match[5] || "");
      }
      get search() {
        const query = this.searchParams.toString();
        return query ? "?" + query : "";
      }
      set search(value) {
        this.searchParams = new URLSearchParams(String(value ?? ""));
      }
      get href() { return this.origin + this.pathname + this.search + this.hash; }
      toString() { return this.href; }
    };
  }

  let nextTimerId = 1;
  const activeTimers = new Map();
  g.setTimeout = (fn, delay = 0, ...args) => {
    const id = nextTimerId++;
    const token = { cancelled: false };
    activeTimers.set(id, token);
    const ms = Math.max(0, Math.min(Number(delay) || 0, 60000));
    if (typeof fn === "function") {
      bridge.scheduleTimer(id, ms).then((fire) => {
        if (!fire || token.cancelled || !activeTimers.has(id)) return;
        activeTimers.delete(id);
        try {
          fn(...args);
        } catch (err) {
          emitLog("error", ["[timer]", err]);
        }
      }).catch(() => {
        activeTimers.delete(id);
      });
    }
    return id;
  };
  g.clearTimeout = (id) => {
    const token = activeTimers.get(id);
    if (!token) return;
    token.cancelled = true;
    activeTimers.delete(id);
    bridge.cancelTimer(id);
  };
  if (!g.requestAnimationFrame) {
    g.requestAnimationFrame = (cb) => g.setTimeout(() => cb(Date.now()), 16);
    g.cancelAnimationFrame = (id) => g.clearTimeout(id);
  }
  if (!g.performance) {
    g.performance = { now: () => Date.now() };
  }

  const parseJsonSafe = (raw, fallback) => {
    if (raw === null || raw === undefined || raw === "") return fallback;
    try { return JSON.parse(raw); } catch (_) { return fallback; }
  };
  const makeCodedError = (code, message) => {
    const err = new Error(message || code);
    err.code = code;
    return err;
  };

  const pluginMeta = parseJsonSafe(bridge.getPluginMetaJson(), {});
  const userSettingsCache = Object.assign({}, pluginMeta.userSettings || {});
  const handlers = new Map();
  const settingChangeHandlers = new Map();
  const playerEventHandlers = new Map();
  const registeredSources = {};

  const splayerUtils = {
    buffer: {
      from: (input, encoding) => BufferApi.from(input, encoding),
      bufToString: (val, encoding = "utf-8") => BufferApi.from(val).toString(encoding),
      concat: (list, totalLength) => BufferApi.concat(list, totalLength)
    },
    base64: {
      encode: (val) => bytesToBase64(utf8Encode(val)),
      decode: (val) => utf8Decode(base64ToBytes(val))
    },
    crypto: {
      md5: (input) => cryptoBridge.digestHex("md5", bytesToBase64(toBytes(input))),
      sha1: (input) => cryptoBridge.digestHex("sha1", bytesToBase64(toBytes(input))),
      sha256: (input) => cryptoBridge.digestHex("sha256", bytesToBase64(toBytes(input))),
      hmac: (alg, key, input) =>
        cryptoBridge.hmacHex(String(alg), bytesToBase64(toBytes(key)), bytesToBase64(toBytes(input))),
      randomBytes: (size) => BufferApi.from(base64ToBytes(cryptoBridge.randomBytesBase64(Number(size) || 0))),
      aesEncrypt: (data, key, mode, iv) =>
        BufferApi.from(
          base64ToBytes(
            cryptoBridge.aesTransformBase64(
              true,
              bytesToBase64(toBytes(data)),
              bytesToBase64(toBytes(key)),
              String(mode),
              iv ? bytesToBase64(toBytes(iv)) : ""
            )
          )
        ),
      aesDecrypt: (data, key, mode, iv) =>
        BufferApi.from(
          base64ToBytes(
            cryptoBridge.aesTransformBase64(
              false,
              bytesToBase64(toBytes(data)),
              bytesToBase64(toBytes(key)),
              String(mode),
              iv ? bytesToBase64(toBytes(iv)) : ""
            )
          )
        ),
      rsaEncrypt: (data, publicKey) =>
        BufferApi.from(
          base64ToBytes(
            cryptoBridge.rsaEncryptBase64(bytesToBase64(toBytes(data)), String(publicKey), 0)
          )
        )
    },
    zlib: {
      inflate: (input) => BufferApi.from(base64ToBytes(cryptoBridge.zlibTransformBase64("inflate", bytesToBase64(toBytes(input))))),
      deflate: (input) => BufferApi.from(base64ToBytes(cryptoBridge.zlibTransformBase64("deflate", bytesToBase64(toBytes(input))))),
      gunzip: (input) => BufferApi.from(base64ToBytes(cryptoBridge.zlibTransformBase64("gunzip", bytesToBase64(toBytes(input))))),
      gzip: (input) => BufferApi.from(base64ToBytes(cryptoBridge.zlibTransformBase64("gzip", bytesToBase64(toBytes(input)))))
    }
  };

  const splayerRequest = async (url, options = {}) => {
    const opts = options || {};
    const method = String(opts.method || "GET").toUpperCase();
    const headers = {};
    if (opts.headers && typeof opts.headers === "object") {
      for (const [k, v] of Object.entries(opts.headers)) {
        if (v !== undefined && v !== null) headers[k] = String(v);
      }
    }
    let body = "";
    if (opts.body !== undefined && opts.body !== null) {
      if (typeof opts.body === "string") body = opts.body;
      else if (opts.body instanceof Uint8Array || opts.body instanceof ArrayBuffer) {
        body = utf8Decode(toBytes(opts.body));
      } else {
        body = JSON.stringify(opts.body);
      }
    }
    const responseType = typeof opts.responseType === "string" ? opts.responseType.toLowerCase() : "text";
    const timeout = typeof opts.timeout === "number" && Number.isFinite(opts.timeout) ? opts.timeout : 0;
    const rawJson = await bridge.requestJson(
      JSON.stringify({
        url: String(url || ""),
        method,
        headers,
        body,
        timeout,
        responseType
      })
    );
    const resp = JSON.parse(rawJson);
    if (!resp.ok) {
      throw makeCodedError(resp.code || "PLUGIN_NETWORK_ERROR", resp.message || "network error");
    }
    let parsedBody = resp.body;
    if (responseType === "arraybuffer" || responseType === "buffer") {
      parsedBody = base64ToBytes(resp.bodyBase64 || "");
    } else if (responseType === "json") {
      try { parsedBody = JSON.parse(resp.body); } catch (_) { parsedBody = resp.body; }
    }
    return {
      status: resp.status,
      headers: resp.headers || {},
      body: parsedBody
    };
  };

  const reportSources = (sources) => {
    if (!sources || typeof sources !== "object") return;
    const normalized = {};
    for (const [key, cap] of Object.entries(sources)) {
      if (!cap || typeof cap !== "object") continue;
      normalized[key] = {
        name: typeof cap.name === "string" ? cap.name : key,
        actions: Array.isArray(cap.actions) ? cap.actions.map(String) : [],
        qualities: Array.isArray(cap.qualities || cap.qualitys)
          ? (cap.qualities || cap.qualitys).map(String)
          : []
      };
      registeredSources[key] = normalized[key];
    }
    bridge.reportSourcesJson(JSON.stringify(normalized));
  };

  const splayer = {
    pluginId: pluginMeta.pluginId || "",
    apiLevel: pluginMeta.apiLevel || 5,
    locale: pluginMeta.locale || "zh-CN",
    appVersion: pluginMeta.appVersion || "android",
    request: splayerRequest,
    register(args) {
      if (!args || typeof args !== "object") return;
      if (args.sources) reportSources(args.sources);
      if (Array.isArray(args.settings)) {
        for (const item of args.settings) {
          if (item && item.key && !(item.key in userSettingsCache)) {
            userSettingsCache[item.key] = item.default;
          }
        }
        bridge.reportSettingsCount(args.settings.length);
      }
    },
    on(action, handler) {
      if (typeof action !== "string" || typeof handler !== "function") return;
      handlers.set(action, handler);
      bridge.reportAction(action);
    },
    log: {
      debug: (...args) => emitLog("debug", args),
      info: (...args) => emitLog("info", args),
      warn: (...args) => emitLog("warn", args),
      error: (...args) => emitLog("error", args)
    },
    storage: {
      async get(key) {
        const raw = await bridge.storageGet(String(key));
        return raw === null || raw === undefined ? null : parseJsonSafe(raw, null);
      },
      async set(key, value) {
        await bridge.storageSet(String(key), JSON.stringify(value ?? null));
      },
      async remove(key) {
        await bridge.storageRemove(String(key));
      },
      async keys() {
        const raw = await bridge.storageKeys();
        return parseJsonSafe(raw, []);
      }
    },
    getSetting(key) {
      return userSettingsCache[key];
    },
    onSettingChange(key, handler) {
      if (typeof key !== "string" || typeof handler !== "function") return;
      const list = settingChangeHandlers.get(key) || [];
      list.push(handler);
      settingChangeHandlers.set(key, list);
    },
    player: {
      on(kind, handler) {
        const list = playerEventHandlers.get(kind) || [];
        list.push(handler);
        playerEventHandlers.set(kind, list);
      },
      play: () => {},
      pause: () => {},
      next: () => {},
      prev: () => {},
      seek: () => {},
      setVolume: () => {},
      getPosition: async () => 0,
      stop: async () => {},
      playTrack: async () => { throw makeCodedError("PLUGIN_PERMISSION_DENIED", "control disabled in background sandbox"); },
      addToQueue: async () => { throw makeCodedError("PLUGIN_PERMISSION_DENIED", "control disabled in background sandbox"); },
      setPlayMode: async () => { throw makeCodedError("PLUGIN_PERMISSION_DENIED", "control disabled in background sandbox"); },
      getQueue: async () => ({ list: [], index: -1 }),
      getStatus: async () => ({}),
      getNowPlaying: async () => null
    },
    music: {
      searchOnline: async () => { throw makeCodedError("PLUGIN_UNKNOWN", "searchOnline not available on Android"); },
      searchLibrary: async () => { throw makeCodedError("PLUGIN_UNKNOWN", "searchLibrary not available in background sandbox"); }
    },
    api: {
      call: async () => { throw makeCodedError("PLUGIN_UNKNOWN", "api.call not available on Android"); }
    },
    notify: async () => {},
    utils: splayerUtils
  };
  g.splayer = splayer;

  // LX 用户音源脚本兼容层，语义对齐 src/platform/android/plugin-host/lx-shim.ts
  const LX_TO_HOST_QUALITY = {
    "128k": "lq", "128": "lq", standard: "lq",
    "192k": "sq", "192": "sq",
    "320k": "hq", "320": "hq", high: "hq", hq: "hq",
    flac: "lossless", ape: "lossless", wav: "lossless", lossless: "lossless", sq: "lossless",
    flac24bit: "hi-res", hires: "hi-res", "hi-res": "hi-res"
  };
  const HOST_TO_LX_QUALITY = {
    lq: "128k", sq: "192k", hq: "320k", lossless: "flac", "hi-res": "flac24bit"
  };
  const LX_QUALITY_ORDER = ["128k", "192k", "320k", "flac", "flac24bit"];
  const LX_ACTION_MAP = {
    musicUrl: "musicUrl",
    musicSearch: "musicSearch",
    search: "musicSearch",
    lyric: "musicLyric",
    musicLyric: "musicLyric",
    pic: "musicPic",
    musicPic: "musicPic",
    comment: "musicComment",
    musicComment: "musicComment"
  };
  const unwrapPluginTrackId = (val) => {
    const s = String(val ?? "");
    if (!s.startsWith("plugin:")) return s;
    const parts = s.split(":");
    if (parts.length < 4) return s;
    try { return decodeURIComponent(parts.slice(3).join(":")) || s; } catch (_) { return s; }
  };
  const resolveLxQuality = (quality, declared = []) => {
    const req = HOST_TO_LX_QUALITY[quality || "hq"] || "320k";
    const known = declared.filter((item) => LX_QUALITY_ORDER.indexOf(item) >= 0);
    if (known.length === 0 || known.includes(req)) return req;
    const reqRank = LX_QUALITY_ORDER.indexOf(req);
    const lower = known
      .filter((item) => LX_QUALITY_ORDER.indexOf(item) <= reqRank)
      .sort((a, b) => LX_QUALITY_ORDER.indexOf(b) - LX_QUALITY_ORDER.indexOf(a));
    if (lower.length > 0) return lower[0];
    return known.sort((a, b) => LX_QUALITY_ORDER.indexOf(a) - LX_QUALITY_ORDER.indexOf(b))[0];
  };
  const nestedText = (value) => {
    if (typeof value === "string") return value.trim();
    if (typeof value === "number") return String(value);
    if (Array.isArray(value)) return value.map(nestedText).filter(Boolean).join("/");
    if (value && typeof value === "object") return nestedText(value.name ?? value.title ?? value.url);
    return "";
  };

  let lxRequestHandler = null;
  let lxSourcesRegistered = false;
  let lxInitedNotified = false;
  let lxUpdateAlerted = false;
  const lxInitedHandlers = [];
  let lxDeclaredQualities = {};
  const lxSearchCache = new Map();
  const LX_SEARCH_CACHE_LIMIT = 400;

  const rememberLxCandidate = (source, candidate) => {
    const extra = candidate.extra && typeof candidate.extra === "object" ? candidate.extra : {};
    const flat = Object.assign({}, extra, candidate);
    for (const key of [flat.id, flat.songmid, flat.hash]) {
      if (typeof key !== "string" || !key) continue;
      const ck = source + ":" + key;
      lxSearchCache.delete(ck);
      lxSearchCache.set(ck, flat);
    }
    while (lxSearchCache.size > LX_SEARCH_CACHE_LIMIT) {
      const oldest = lxSearchCache.keys().next().value;
      if (oldest === undefined) break;
      lxSearchCache.delete(oldest);
    }
  };
  const lookupLxCandidate = (source, musicInfo) => {
    const info = musicInfo || {};
    const meta = info.meta && typeof info.meta === "object" ? info.meta : {};
    for (const v of [info.songmid, info.id, info.songId, meta.songId, info.hash]) {
      if (typeof v !== "string" && typeof v !== "number") continue;
      const hit = lxSearchCache.get(source + ":" + unwrapPluginTrackId(String(v)));
      if (hit) return hit;
    }
    return {};
  };
  const normalizeLxMusicInfo = (raw, source, quality, fallback = {}) => {
    const info = raw || { songmid: "" };
    const meta = info.meta && typeof info.meta === "object" ? info.meta : {};
    const fbMeta = fallback.meta && typeof fallback.meta === "object" ? fallback.meta : {};
    const textAt = (key) => {
      const v = info[key] ?? meta[key] ?? fallback[key] ?? fbMeta[key];
      if (typeof v === "string") return v.trim();
      if (typeof v === "number" && Number.isFinite(v)) return String(v);
      return "";
    };
    const name = textAt("name") || textAt("title");
    const singer = textAt("singer") || textAt("artist");
    const albumName = textAt("albumName");
    const albumId = textAt("albumId");
    const songmid = unwrapPluginTrackId(textAt("songmid") || textAt("id"));
    const id = unwrapPluginTrackId(textAt("id")) || songmid;
    const isKugou = source === "kg" || source === "kugou";
    const strMediaMid = textAt("strMediaMid") || textAt("mediaMid");
    const ids = {
      id,
      songmid,
      songId: unwrapPluginTrackId(textAt("songId")) || id,
      hash: textAt("hash") || (isKugou && /^[0-9a-f]{32}$/i.test(id) ? id : ""),
      strMediaMid,
      mediaMid: textAt("mediaMid") || strMediaMid,
      mid: textAt("mid"),
      albumMid: textAt("albumMid"),
      albumAudioId: textAt("albumAudioId"),
      copyrightId: textAt("copyrightId"),
      rid: textAt("rid"),
      musicrid: textAt("musicrid")
    };
    const types = Array.isArray(info.types) ? info.types.filter((t) => typeof t === "string") : [];
    if (!types.includes(quality)) types.push(quality);
    const streamTypes = info._types && typeof info._types === "object" ? Object.assign({}, info._types) : {};
    const streamKey = ids.hash || strMediaMid || ids.musicrid;
    if (!streamTypes[quality] && streamKey) streamTypes[quality] = { size: 0, hash: streamKey };
    const out = Object.assign({}, info, {
      id,
      songmid,
      name,
      singer,
      source,
      albumId,
      albumName,
      interval: typeof info.interval === "string" ? info.interval : null,
      img: info.img ?? info.pic ?? meta.picUrl ?? info.picUrl ?? fallback.img ?? null,
      lrc: info.lrc ?? null,
      otherSource: info.otherSource ?? null,
      types,
      _types: streamTypes,
      typeUrl: info.typeUrl && typeof info.typeUrl === "object" ? info.typeUrl : {},
      meta: Object.assign({}, meta, { songId: ids.songId, albumName, albumId })
    });
    for (const [k, v] of Object.entries(ids)) {
      if (v) out[k] = v;
    }
    for (const k of ["hash", "strMediaMid", "albumAudioId", "copyrightId", "rid", "musicrid"]) {
      if (ids[k]) out.meta[k] = ids[k];
    }
    return out;
  };
  const notifyLxInited = (sources) => {
    lxInitedNotified = true;
    const payload = { status: true, sources, openDevTools: false };
    for (const fn of lxInitedHandlers) {
      try { fn(payload); } catch (err) { emitLog("warn", ["[lx] inited handler error:", err]); }
    }
  };
  const EVENT_NAMES = {
    request: "request",
    inited: "inited",
    updateAlert: "updateAlert",
    showConfigView: "showConfigView"
  };
  g.lx = {
    EVENT_NAMES,
    version: "2.0.0",
    env: "desktop",
    currentScriptInfo: {
      name: (pluginMeta.scriptInfo && pluginMeta.scriptInfo.name) || "",
      description: (pluginMeta.scriptInfo && pluginMeta.scriptInfo.description) || "",
      version: (pluginMeta.scriptInfo && pluginMeta.scriptInfo.version) || "",
      author: (pluginMeta.scriptInfo && pluginMeta.scriptInfo.author) || "",
      homepage: (pluginMeta.scriptInfo && pluginMeta.scriptInfo.homepage) || "",
      rawScript: pluginMeta.rawScript || ""
    },
    utils: {
      crypto: {
        aesEncrypt: (buf, mode, key, iv) => splayerUtils.crypto.aesEncrypt(buf, key, mode, iv),
        rsaEncrypt: (buf, key) =>
          BufferApi.from(
            base64ToBytes(cryptoBridge.rsaEncryptBase64(bytesToBase64(toBytes(buf)), String(key), 128))
          ),
        randomBytes: (size) => splayerUtils.crypto.randomBytes(size),
        md5: (input) => splayerUtils.crypto.md5(input)
      },
      buffer: {
        from: (data, encoding) => BufferApi.from(data, encoding),
        bufToString: (val, encoding = "utf-8") => {
          if (typeof val === "string") return BufferApi.from(val, "latin1").toString(encoding);
          return BufferApi.from(val).toString(encoding);
        }
      },
      zlib: {
        inflate: async (val) => splayerUtils.zlib.inflate(val),
        deflate: async (val) => splayerUtils.zlib.deflate(val)
      }
    },
    request(url, options, callback) {
      const opts = options || {};
      const method = String(opts.method || "GET").toUpperCase();
      const headers = {};
      if (opts.headers && typeof opts.headers === "object") {
        for (const [k, v] of Object.entries(opts.headers)) {
          if (v !== undefined && v !== null) headers[k] = String(v);
        }
      }
      let body;
      const rawForm = opts.form || opts.formData;
      if (opts.body !== undefined && opts.body !== null) {
        if (typeof opts.body === "string") body = opts.body;
        else if (opts.body instanceof Uint8Array || opts.body instanceof ArrayBuffer) {
          body = utf8Decode(toBytes(opts.body));
        } else {
          try { body = JSON.stringify(opts.body); } catch (_) { body = undefined; }
        }
      } else if (rawForm && typeof rawForm === "object") {
        const params = new URLSearchParams();
        for (const [k, v] of Object.entries(rawForm)) {
          if (v !== undefined && v !== null) params.append(k, String(v));
        }
        body = params.toString();
        if (!Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) {
          headers["content-type"] = "application/x-www-form-urlencoded";
        }
      }
      let aborted = false;
      const safeCb = (err, resp, parsed) => {
        if (aborted) return;
        try { callback(err, resp, parsed); } catch (e) { emitLog("warn", ["[lx] request cb error:", e]); }
      };
      const reqType = typeof opts.responseType === "string" ? opts.responseType.toLowerCase() : "text";
      const binary = reqType === "arraybuffer" || reqType === "buffer";
      splayerRequest(url, {
        method,
        headers,
        body,
        timeout: typeof opts.timeout === "number" ? opts.timeout : undefined,
        responseType: binary ? "arraybuffer" : reqType === "json" ? "json" : "text"
      }).then((resp) => {
        if (aborted) return;
        const val = resp.body;
        const raw = binary
          ? BufferApi.from(val)
          : BufferApi.from(typeof val === "string" ? val : JSON.stringify(val ?? ""));
        const outBody = binary ? raw : (val ?? "");
        safeCb(
          null,
          {
            statusCode: resp.status,
            statusMessage: resp.status === 200 ? "OK" : "",
            headers: resp.headers,
            bytes: raw.byteLength,
            raw,
            body: outBody
          },
          outBody
        );
      }).catch((err) => {
        if (aborted) return;
        safeCb(err instanceof Error ? err : new Error(String(err)));
      });
      return () => { aborted = true; };
    },
    on(eventName, handler) {
      if (eventName === EVENT_NAMES.request) {
        lxRequestHandler = handler;
        return Promise.resolve();
      }
      if (eventName === EVENT_NAMES.inited) {
        lxInitedHandlers.push(handler);
        return Promise.resolve();
      }
      if (eventName === EVENT_NAMES.showConfigView) {
        return Promise.resolve();
      }
      return Promise.reject(new Error("The event is not supported: " + eventName));
    },
    send(eventName, data = {}) {
      if (eventName === EVENT_NAMES.inited) {
        const rawSources = data && data.sources;
        if (rawSources && lxSourcesRegistered) {
          return Promise.reject(new Error("Script is inited"));
        }
        const normalized = {};
        const declared = {};
        if (rawSources && typeof rawSources === "object") {
          lxSourcesRegistered = true;
          for (const [key, rawCap] of Object.entries(rawSources)) {
            if (!rawCap || typeof rawCap !== "object") continue;
            const rawQ = (rawCap.qualitys || rawCap.qualities || []).map((q) => String(q).toLowerCase());
            const qSet = new Set();
            for (const q of rawQ) {
              const mapped = LX_TO_HOST_QUALITY[q];
              if (mapped) qSet.add(mapped);
            }
            const actions = [];
            for (const a of rawCap.actions || []) {
              const mapped = LX_ACTION_MAP[a];
              if (mapped && !actions.includes(mapped)) actions.push(mapped);
            }
            if (actions.length === 0) continue;
            normalized[key] = {
              name: rawCap.name || key,
              actions,
              qualities: Array.from(qSet)
            };
            declared[key] = rawQ;
          }
          lxDeclaredQualities = declared;
          reportSources(normalized);
          bridge.reportLxInitedJson(JSON.stringify(normalized));
        }
        notifyLxInited(normalized);
        return Promise.resolve();
      }
      if (eventName === EVENT_NAMES.updateAlert) {
        if (lxUpdateAlerted) {
          return Promise.reject(new Error("The update alert can only be called once."));
        }
        lxUpdateAlerted = true;
        bridge.reportUpdateAlertJson(JSON.stringify(data || {}));
        return Promise.resolve();
      }
      if (eventName === EVENT_NAMES.showConfigView) {
        return Promise.resolve();
      }
      return Promise.reject(new Error("The event is not supported: " + eventName));
    }
  };

  // 默认挂载 LX 动作分派器，脚本随后通过 splayer.on 可覆盖为原生协议处理器
  handlers.set("musicUrl", async (params) => {
    if (!lxRequestHandler) throw makeCodedError("PLUGIN_NOT_READY", "lx plugin has not registered the request handler");
    const req = params || {};
    const source = req.source || "";
    const quality = resolveLxQuality(req.quality, lxDeclaredQualities[source] || []);
    const raw = await lxRequestHandler({
      source,
      action: "musicUrl",
      info: {
        type: quality,
        musicInfo: normalizeLxMusicInfo(req.musicInfo, source, quality, lookupLxCandidate(source, req.musicInfo))
      }
    });
    if (typeof raw === "string" && raw.length > 0) return { url: raw };
    if (raw && typeof raw === "object" && typeof raw.url === "string" && raw.url.length > 0) {
      return { url: raw.url, quality: raw.quality, expire: raw.expire };
    }
    throw makeCodedError("PLUGIN_NO_RESULT", "lx plugin returned empty musicUrl result");
  });
  handlers.set("musicSearch", async (params) => {
    if (!lxRequestHandler) throw makeCodedError("PLUGIN_NOT_READY", "lx plugin has not registered the request handler");
    const req = params || {};
    const source = req.source || "";
    const keyword = req.keyword || "";
    const page = req.page || 1;
    const limit = req.limit || 20;
    const raw = await lxRequestHandler({
      source,
      action: "search",
      info: { keyword, text: keyword, page, pagesize: limit, limit }
    });
    if (raw === null || raw === undefined) {
      throw makeCodedError("PLUGIN_NO_RESULT", "lx plugin returned empty musicSearch result");
    }
    const entries = Array.isArray(raw)
      ? raw
      : (raw.list || raw.data || raw.songs || raw.result || []);
    const list = [];
    for (const item of entries) {
      if (!item || typeof item !== "object") continue;
      const meta = item.meta && typeof item.meta === "object" ? item.meta : {};
      const id = nestedText(item.songmid ?? item.id ?? item.songId ?? item.hash ?? item.mid ?? meta.songId);
      const name = nestedText(item.name ?? item.title ?? item.songname ?? item.songName);
      if (!id || !name) continue;
      const seconds = Number(item.interval ?? item.duration);
      const candidate = {
        id,
        name,
        singer: nestedText(item.singer ?? item.artist ?? item.ar) || undefined,
        album: nestedText(item.albumName ?? item.album ?? item.al) || undefined,
        cover: nestedText(item.img ?? item.pic ?? item.picUrl ?? item.cover ?? meta.picUrl) || undefined,
        durationMs: Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : undefined,
        extra: Object.assign({}, item, { id, songmid: nestedText(item.songmid) || id })
      };
      rememberLxCandidate(source, candidate);
      list.push(candidate);
    }
    const totalRaw = Number(raw.total ?? raw.totalCount ?? raw.count);
    const total = Number.isFinite(totalRaw) ? totalRaw : (page - 1) * limit + list.length;
    return {
      list,
      total,
      hasMore: Number.isFinite(totalRaw) ? page * limit < totalRaw : entries.length >= limit
    };
  });
  handlers.set("musicLyric", async (params) => {
    if (!lxRequestHandler) throw makeCodedError("PLUGIN_NOT_READY", "lx plugin has not registered the request handler");
    const req = params || {};
    const source = req.source || "";
    const raw = await lxRequestHandler({
      source,
      action: "lyric",
      info: {
        musicInfo: normalizeLxMusicInfo(req.musicInfo, source, "320k", lookupLxCandidate(source, req.musicInfo))
      }
    });
    if (!raw || typeof raw !== "object") {
      throw makeCodedError("PLUGIN_NO_RESULT", "lx plugin returned empty musicLyric result");
    }
    return raw;
  });
  handlers.set("musicPic", async (params) => {
    if (!lxRequestHandler) throw makeCodedError("PLUGIN_NOT_READY", "lx plugin has not registered the request handler");
    const req = params || {};
    const source = req.source || "";
    const raw = await lxRequestHandler({
      source,
      action: "pic",
      info: {
        musicInfo: normalizeLxMusicInfo(req.musicInfo, source, "320k", lookupLxCandidate(source, req.musicInfo))
      }
    });
    if (typeof raw === "string" && raw.length > 0) return { url: raw };
    if (raw && typeof raw === "object" && typeof raw.url === "string" && raw.url.length > 0) {
      return { url: raw.url };
    }
    throw makeCodedError("PLUGIN_NO_RESULT", "lx plugin returned empty musicPic result");
  });

  g.__splayerNotifyLxInitedIfNeeded = () => {
    if (!lxInitedNotified) notifyLxInited({});
  };
  g.__splayerUpdateSettingsJson = (json) => {
    const patch = parseJsonSafe(json, {});
    for (const [k, v] of Object.entries(patch)) {
      userSettingsCache[k] = v;
      for (const fn of settingChangeHandlers.get(k) || []) {
        try { fn(v); } catch (err) { emitLog("error", ["[settings]", err]); }
      }
    }
  };
  g.__splayerClearTimers = () => {
    for (const [id, token] of activeTimers.entries()) {
      token.cancelled = true;
      bridge.cancelTimer(id);
    }
    activeTimers.clear();
  };
  g.__splayerInvokeAction = async (callId, action, paramsJson) => {
    const handler = handlers.get(action);
    if (!handler) {
      bridge.resolveActionJson(
        String(callId),
        JSON.stringify({ ok: false, code: "PLUGIN_ACTION_UNSUPPORTED", message: "action not registered: " + action })
      );
      return;
    }
    try {
      const params = parseJsonSafe(paramsJson, {});
      const value = await Promise.resolve(handler(params));
      bridge.resolveActionJson(
        String(callId),
        JSON.stringify({ ok: true, data: value === undefined ? null : value })
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const code =
        (err && typeof err.code === "string" && err.code) ||
        (/out of memory/i.test(message) ? "PLUGIN_MEMORY_LIMIT" : "PLUGIN_SCRIPT_ERROR");
      bridge.resolveActionJson(String(callId), JSON.stringify({ ok: false, code, message }));
    }
  };
})();
""".trimIndent()
}
