package com.splayer.next.plugins.quickjs

import android.content.Context
import com.splayer.next.plugins.BoundedRead
import org.json.JSONObject
import java.io.File

/**
 * 原生插件脚本加载器
 *
 * 读取渲染层已落盘的 `{dataRoot}/plugins/registry.json` 与 `plugins/scripts/<fileName>`，
 * 并与 `splayer_store` 偏好中的 `plugins.<id>.{enabled,permissions,settings}` 对齐；
 * 同时支持合并来自桥接层的内存内置脚本（如随 Vite `?raw` 分发的 `chksz.splayer-source.js`）
 */
internal object NativePluginLoader {
    /** 与 `SplayerStorePlugin.PREFS_NAME` 保持一致 */
    private const val STORE_PREFS_NAME = "splayer_store"

    /** 在线/本地单脚本大小硬上限，与 `INSTALL_URL_MAX_SIZE` 一致 */
    private const val MAX_SCRIPT_BYTES = 9L * 1024L * 1024L

    /** 最多同时加载的插件数，防止异常配置撑爆原生内存 */
    private const val MAX_LOADED_PLUGINS = 8

    /** 宿主当前支持的最高 API 级别，与 `HOST_API_LEVEL` 一致 */
    private const val HOST_API_LEVEL = 5

    /**
     * 从 Android 应用环境加载所有已启用插件规格
     * @param context - 应用 Context
     * @param builtinSpecs - 渲染层同步的内存内置脚本（用户已落盘同 id 插件时以磁盘版本为准）
     * @returns 待装入 [NativePluginSandbox] 的脚本列表
     */
    fun loadEnabledFromContext(
        context: Context,
        builtinSpecs: List<PluginScriptSpec> = emptyList(),
    ): List<PluginScriptSpec> {
        val appContext = context.applicationContext ?: context
        val dataRoot = appContext.getExternalFilesDir(null) ?: appContext.filesDir
        val prefs = appContext.getSharedPreferences(STORE_PREFS_NAME, Context.MODE_PRIVATE)
        val rawPrefs = buildMap<String, String> {
            for ((key, value) in prefs.all) {
                if (value is String) put(key, value)
            }
        }
        return loadEnabledFromStorage(
            dataRoot = dataRoot,
            prefs = rawPrefs,
            builtinSpecs = builtinSpecs,
        )
    }

    /**
     * 基于数据目录与偏好映射加载启用插件（纯 JVM 可测）
     * @param dataRoot - 应用数据根目录
     * @param prefs - `splayer_store` 偏好键值快照
     * @param builtinSpecs - 内存内置脚本列表
     * @returns 过滤掉禁用、无网络权限及超限脚本后的列表
     */
    fun loadEnabledFromStorage(
        dataRoot: File,
        prefs: Map<String, String>,
        builtinSpecs: List<PluginScriptSpec> = emptyList(),
    ): List<PluginScriptSpec> {
        val result = LinkedHashMap<String, PluginScriptSpec>()

        val registryFile = File(File(dataRoot, "plugins"), "registry.json")
        val scriptsDir = File(File(dataRoot, "plugins"), "scripts")
        if (registryFile.isFile) {
            val registryJson = runCatching {
                registryFile.inputStream().use {
                    JSONObject(BoundedRead.readBounded(it, 1024L * 1024L).toString(Charsets.UTF_8))
                }
            }.getOrNull()
            val pluginsObj = registryJson?.optJSONObject("plugins")
            if (pluginsObj != null) {
                val keys = pluginsObj.keys()
                while (keys.hasNext() && result.size < MAX_LOADED_PLUGINS) {
                    val id = keys.next()
                    val manifest = pluginsObj.optJSONObject(id) ?: continue
                    val apiLevel = manifest.optInt("apiLevel", 1)
                    if (apiLevel > HOST_API_LEVEL) continue
                    if (!isPluginEnabled(prefs, id)) continue
                    val fileName = manifest.optString("fileName", "$id.js").trim()
                    if (fileName.isEmpty() || fileName.contains('/') || fileName.contains('\\') || fileName.contains("..")) {
                        continue
                    }
                    val scriptFile = File(scriptsDir, fileName)
                    if (!scriptFile.isFile) continue
                    val source = runCatching {
                        scriptFile.inputStream().use {
                            BoundedRead.readBounded(it, MAX_SCRIPT_BYTES).toString(Charsets.UTF_8)
                        }
                    }.getOrNull() ?: continue
                    val settings = parseSettingsPref(prefs, id)
                    val networkAllowed = isNetworkAllowed(prefs, id)
                    result[id] = PluginScriptSpec(
                        pluginId = id,
                        source = source,
                        fileName = fileName,
                        apiLevel = apiLevel,
                        userSettings = settings,
                        scriptInfo = PluginScriptInfo(
                            name = manifest.optString("name", id),
                            description = manifest.optString("description", ""),
                            version = manifest.optString("version", ""),
                            author = manifest.optString("author", ""),
                            homepage = manifest.optString("homepage", ""),
                        ),
                        networkAllowed = networkAllowed,
                    )
                }
            }
        }

        for (builtin in builtinSpecs) {
            if (result.size >= MAX_LOADED_PLUGINS) break
            if (result.containsKey(builtin.pluginId)) continue
            if (!isPluginEnabled(prefs, builtin.pluginId)) continue
            val settings = if (builtin.userSettings.isNotEmpty()) {
                builtin.userSettings
            } else {
                parseSettingsPref(prefs, builtin.pluginId)
            }
            val networkAllowed = builtin.networkAllowed && isNetworkAllowed(prefs, builtin.pluginId)
            result[builtin.pluginId] = builtin.copy(
                userSettings = settings,
                networkAllowed = networkAllowed,
            )
        }

        return result.values.toList()
    }

    /**
     * 解析桥接层传入的插件脚本清单（仅接受非空、未超限、最多 8 份）
     * @param raw - Capacitor JSON 对象
     */
    fun parseBridgePluginSpecs(raw: JSONObject?): List<PluginScriptSpec> {
        val array = raw?.optJSONArray("plugins") ?: return emptyList()
        val count = minOf(array.length(), MAX_LOADED_PLUGINS)
        val out = ArrayList<PluginScriptSpec>(count)
        for (index in 0 until count) {
            val item = array.optJSONObject(index) ?: continue
            val pluginId = item.optString("pluginId", "").trim()
            val source = item.optString("source", "")
            if (pluginId.isEmpty() || source.isEmpty()) continue
            if (source.toByteArray(Charsets.UTF_8).size.toLong() > MAX_SCRIPT_BYTES) continue
            val apiLevel = item.optInt("apiLevel", 2)
            if (apiLevel > HOST_API_LEVEL) continue
            val infoObj = item.optJSONObject("scriptInfo")
            out.add(
                PluginScriptSpec(
                    pluginId = pluginId,
                    source = source,
                    fileName = item.optString("fileName", "$pluginId.js").ifBlank { "$pluginId.js" },
                    apiLevel = apiLevel,
                    locale = item.optString("locale", "zh-CN").ifBlank { "zh-CN" },
                    appVersion = item.optString("appVersion", "android").ifBlank { "android" },
                    userSettings = jsonObjectToMap(item.optJSONObject("userSettings")),
                    scriptInfo = PluginScriptInfo(
                        name = infoObj?.optString("name", pluginId) ?: pluginId,
                        description = infoObj?.optString("description", "") ?: "",
                        version = infoObj?.optString("version", "") ?: "",
                        author = infoObj?.optString("author", "") ?: "",
                        homepage = infoObj?.optString("homepage", "") ?: "",
                    ),
                    networkAllowed = item.optBoolean("networkAllowed", true),
                ),
            )
        }
        return out
    }

    private fun isPluginEnabled(prefs: Map<String, String>, pluginId: String): Boolean =
        prefs["plugins.$pluginId.enabled"] != "0"

    private fun isNetworkAllowed(prefs: Map<String, String>, pluginId: String): Boolean {
        val raw = prefs["plugins.$pluginId.permissions"] ?: return true
        val json = runCatching { JSONObject(raw) }.getOrNull() ?: return true
        return json.optBoolean("network", true)
    }

    private fun parseSettingsPref(prefs: Map<String, String>, pluginId: String): Map<String, Any?> {
        val raw = prefs["plugins.$pluginId.settings"] ?: return emptyMap()
        return jsonObjectToMap(runCatching { JSONObject(raw) }.getOrNull())
    }
}
