package com.splayer.next.plugins

import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

/**
 * 原生文件范围策略的单元测试
 *
 * 覆盖根目录内部、根目录自身、前缀相似目录与路径穿越等边界
 */
class AppFilePolicyTest {
    @get:Rule
    val temp = TemporaryFolder()

    /**
     * 根目录内的文件应解析为规范化路径
     */
    @Test
    fun acceptsFileInsideRoot() {
        val root = temp.newFolder("app")
        val nested = File(root, "sub/a.txt").apply {
            parentFile?.mkdirs()
            writeText("x")
        }
        val resolved = AppFilePolicy.resolveInside(nested.absolutePath, listOf(root))
        assertEquals(nested.canonicalFile, resolved)
    }

    /**
     * 根目录自身也在允许范围内
     */
    @Test
    fun acceptsRootDirectoryItself() {
        val root = temp.newFolder("app")
        assertEquals(root.canonicalFile, AppFilePolicy.resolveInside(root.absolutePath, listOf(root)))
    }

    /**
     * 名字仅以根目录名为前缀的兄弟目录必须拒绝
     */
    @Test
    fun rejectsSiblingWithSamePrefix() {
        val root = temp.newFolder("app")
        val sibling = temp.newFolder("app-evil")
        val file = File(sibling, "secret.txt").apply { writeText("x") }
        assertNull(AppFilePolicy.resolveInside(file.absolutePath, listOf(root)))
    }

    /**
     * 通过 .. 跳出根目录的路径必须拒绝
     */
    @Test
    fun rejectsParentTraversal() {
        val root = temp.newFolder("app")
        val sibling = temp.newFolder("app-evil")
        val file = File(sibling, "secret.txt").apply { writeText("x") }
        val traversed = File(root, "../app-evil/secret.txt").absolutePath
        assertNull(AppFilePolicy.resolveInside(traversed, listOf(root)))
    }

    /**
     * 仍落在根目录内的 .. 路径应正常解析
     */
    @Test
    fun allowsTraversalThatStaysInsideRoot() {
        val root = temp.newFolder("app")
        val file = File(root, "a.txt").apply { writeText("x") }
        val resolved = AppFilePolicy.resolveInside(File(root, "sub/../a.txt").path, listOf(root))
        assertEquals(file.canonicalFile, resolved)
    }

    /**
     * 空值、空白与相对路径都应拒绝
     */
    @Test
    fun rejectsBlankAndRelativePaths() {
        val root = temp.newFolder("app")
        assertNull(AppFilePolicy.resolveInside(null, listOf(root)))
        assertNull(AppFilePolicy.resolveInside("", listOf(root)))
        assertNull(AppFilePolicy.resolveInside("   ", listOf(root)))
        assertNull(AppFilePolicy.resolveInside("a.txt", listOf(root)))
    }
}
