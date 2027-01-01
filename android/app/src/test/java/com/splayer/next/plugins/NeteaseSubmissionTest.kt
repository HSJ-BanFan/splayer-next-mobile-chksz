package com.splayer.next.plugins

import com.getcapacitor.JSObject
import com.getcapacitor.PluginCall
import okhttp3.Request
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.net.ServerSocket
import java.net.Socket
import java.net.URLEncoder
import java.util.concurrent.CompletableFuture
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/** 通过真实 Capacitor 调用与 HTTP 服务验证完整业务体送达后的重复提交 */
class NeteaseSubmissionTest {
    /** 复现未标记请求体在复用连接断开后被 OkHttp 自动重放 */
    @Test
    fun recordsBaselineReplayForEveryWriteEndpoint() {
        verifyMatrix(singleSubmission = false)
    }

    /** 验证写接口标记贯通原生插件后只提交一次并向调用方拒绝结果 */
    @Test
    fun rejectsAmbiguousResultWithoutReplayingEveryWriteEndpoint() {
        verifyMatrix(singleSubmission = true)
    }

    /** 验证共享客户端的默认连接恢复、CookieJar 与连接池配置保持不变 */
    @Test
    fun keepsOrdinaryClientRecoveryAndSharedResources() {
        val clients = SplayerHttpClients.create(InMemorySharedPreferences())
        assertTrue(clients.cookieClient.retryOnConnectionFailure)
        assertTrue(clients.anonymousClient.retryOnConnectionFailure)
        org.junit.Assert.assertSame(clients.cookieJar, clients.cookieClient.cookieJar)
        org.junit.Assert.assertSame(clients.cookieClient.connectionPool, clients.anonymousClient.connectionPool)
        verifyDisconnect("/read", "", singleSubmission = false, method = "GET")
    }

    /**
     * 使用共享协议矩阵逐项验证原生插件处理与服务端实收业务体次数
     * @param singleSubmission - 是否传入单次提交标记
     */
    private fun verifyMatrix(singleSubmission: Boolean) {
        val root = File(requireNotNull(System.getProperty("splayer.repoRoot")))
        val cases = JSONObject(File(root, "shared/fixtures/netease-write-requests.json").readText())
            .getJSONArray("cases")
        for (index in 0 until cases.length()) {
            val case = cases.getJSONObject(index)
            val uri = case.getString("uri")
            val protocol = case.getString("crypto")
            val payload = case.getJSONObject("data").put("e_r", false)
            val body = if (protocol == "weapi") {
                payload.put("csrf_token", "")
                val encrypted = NeteaseWeapiCrypto.encryptWeapi(payload.toString(), "0123456789abcdef")
                "params=${URLEncoder.encode(encrypted.params, Charsets.UTF_8)}&encSecKey=${encrypted.encSecKey}"
            } else {
                "params=${NeteaseEapiCrypto.encryptEapi(uri, payload.toString())}"
            }
            verifyDisconnect(uri.replaceFirst("/api/", "/$protocol/"), body, singleSubmission)
        }
    }

    /**
     * 预热连接后读取完整写入体并立即断连，第二条连接若到达则返回成功
     * @param path - 协议接口路径
     * @param body - 加密表单请求体
     * @param singleSubmission - Capacitor 的单次提交参数
     * @param method - 请求方法，GET 用于验证普通读取的连接恢复
     */
    private fun verifyDisconnect(
        path: String,
        body: String,
        singleSubmission: Boolean,
        method: String = "POST",
    ) {
        val server = ServerSocket(0)
        server.soTimeout = 1_000
        val executor = Executors.newSingleThreadExecutor()
        val observed = executor.submit<Int> {
            var writes = 0
            server.accept().use { socket ->
                readRequest(socket)
                respond(socket)
                assertEquals(body, readRequest(socket))
                writes++
                socket.setSoLinger(true, 0)
            }
            try {
                server.accept().use { socket ->
                    assertEquals(body, readRequest(socket))
                    writes++
                    respond(socket)
                }
            } catch (_: java.net.SocketTimeoutException) {
                // 单次提交策略下没有第二次业务请求
            }
            writes
        }
        val clients = SplayerHttpClients.create(InMemorySharedPreferences())
        val url = "http://127.0.0.1:${server.localPort}$path"
        try {
            clients.cookieClient.newCall(Request.Builder().url(url).build()).execute()
                .use { it.body?.string() }
            val plugin = SplayerHttpPlugin()
            SplayerHttpPlugin::class.java.getDeclaredField("clients\$delegate").apply {
                isAccessible = true
                set(plugin, lazy { clients })
            }
            val params = JSObject().put("url", url).put("method", method)
                .put("body", body).put("timeoutMs", 3_000L)
                .put("headers", JSObject().put("Content-Type", "application/x-www-form-urlencoded"))
            if (singleSubmission) params.put("singleSubmission", true)
            val call = CapturedCall(params)
            plugin.request(call)
            val succeeded = call.result.get(5, TimeUnit.SECONDS)
            val writes = observed.get(5, TimeUnit.SECONDS)
            println("NETEASE_SUBMISSION method=$method path=$path singleSubmission=$singleSubmission receivedRequests=$writes resolved=$succeeded")
            assertEquals(if (singleSubmission) 1 else 2, writes)
            if (singleSubmission) assertFalse(succeeded) else assertTrue(succeeded)
        } finally {
            server.close()
            executor.shutdownNow()
            clients.cookieClient.connectionPool.evictAll()
            clients.cookieClient.dispatcher.executorService.shutdownNow()
        }
    }

    /** 捕获真正的插件 resolve/reject，避免依赖 WebView 消息分发 */
    private class CapturedCall(params: JSObject) : PluginCall(null, "SplayerHttp", "test", "request", params) {
        val result = CompletableFuture<Boolean>()

        /**
         * 记录原生插件返回成功
         * @param data - 插件响应
         */
        override fun resolve(data: JSObject) {
            result.complete(true)
        }

        /**
         * 记录原生插件返回错误
         * @param msg - 错误描述
         * @param code - 错误码
         * @param ex - 原始异常
         * @param data - 附加数据
         */
        override fun reject(msg: String?, code: String?, ex: Exception?, data: JSObject?) {
            result.complete(false)
        }
    }

    /**
     * 读取完整 HTTP 请求头与 Content-Length 指定的请求体
     * @param socket - 本地服务连接
     * @returns UTF-8 请求体
     */
    private fun readRequest(socket: Socket): String {
        socket.soTimeout = 3_000
        val input = socket.getInputStream()
        val header = StringBuilder()
        while (!header.endsWith("\r\n\r\n")) {
            val next = input.read()
            check(next >= 0) { "请求头未完成" }
            header.append(next.toChar())
        }
        val length = Regex("(?im)^Content-Length: (\\d+)").find(header)?.groupValues?.get(1)?.toInt() ?: 0
        val bytes = input.readNBytes(length)
        check(bytes.size == length) { "请求体未完成" }
        return bytes.toString(Charsets.UTF_8)
    }

    /**
     * 返回可复用连接的成功响应
     * @param socket - 本地服务连接
     */
    private fun respond(socket: Socket) {
        socket.getOutputStream().write("HTTP/1.1 200 OK\r\nContent-Length: 12\r\n\r\n{\"code\":200}".toByteArray())
        socket.getOutputStream().flush()
    }
}
