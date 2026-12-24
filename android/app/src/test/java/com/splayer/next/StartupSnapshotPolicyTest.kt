package com.splayer.next

import android.view.PixelCopy
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

/** 启动快照抓取策略单测，覆盖窗口探测、缩放、失败回收与异常兜底 */
class StartupSnapshotPolicyTest {
    @Test
    fun allowsCaptureOnlyWhenWindowAndDecorAreReady() {
        assertTrue(readyProbe().canCapture)
        assertFalse(readyProbe().copy(hasWindow = false).canCapture)
        assertFalse(readyProbe().copy(decorAttached = false).canCapture)
        assertFalse(readyProbe().copy(hasWindowToken = false).canCapture)
        assertFalse(readyProbe().copy(decorVisible = false).canCapture)
        assertFalse(readyProbe().copy(width = 0).canCapture)
        assertFalse(readyProbe().copy(height = 0).canCapture)
    }

    @Test
    fun skipsCaptureWhenWindowOrDecorIsNotReady() {
        val skipped = listOf(
            readyProbe().copy(hasWindow = false),
            readyProbe().copy(decorAttached = false),
            readyProbe().copy(hasWindowToken = false),
            readyProbe().copy(decorVisible = false),
            readyProbe().copy(width = 0),
            readyProbe().copy(height = 0),
        )
        skipped.forEach { probe ->
            val harness = Harness(probe)
            harness.controller.capture()
            assertTrue(harness.allocations.isEmpty())
            assertTrue(harness.requests.isEmpty())
            assertNull(harness.controller.currentSnapshot())
        }
    }

    @Test
    fun skipsCaptureWhileMaskIsActive() {
        val harness = Harness()
        val held = FakeFrame(540, 1200)
        harness.store.snapshot = held
        harness.maskActive = true

        harness.controller.capture()

        assertTrue(harness.allocations.isEmpty())
        assertTrue(harness.requests.isEmpty())
        assertSame(held, harness.controller.currentSnapshot())
        assertFalse(held.isRecycled)
    }

    @Test
    fun capturesFullFrameAndStoresScaledSnapshotOnSuccess() {
        val harness = Harness(readyProbe(width = 1080, height = 2400))
        harness.requestBehavior = { frame, onResult ->
            assertEquals(1080, frame.width)
            assertEquals(2400, frame.height)
            onResult(PixelCopy.SUCCESS)
        }

        harness.controller.capture()

        assertEquals(listOf(1080 to 2400), harness.allocations)
        assertEquals(1, harness.requests.size)
        assertTrue(harness.requests.single().isRecycled)
        val snapshot = harness.controller.currentSnapshot() as FakeFrame
        assertEquals(540, snapshot.width)
        assertEquals(1200, snapshot.height)
        assertFalse(snapshot.isRecycled)
        assertTrue(harness.warnings.isEmpty())
    }

    @Test
    fun clampsScaledSizeForSinglePixelFrame() {
        assertEquals(SnapshotDimensions(1, 1), scaledSnapshotSize(1, 1))
        assertEquals(SnapshotDimensions(1, 2), scaledSnapshotSize(3, 5))
        assertEquals(SnapshotDimensions(2, 2), scaledSnapshotSize(4, 4))

        val harness = Harness(readyProbe(width = 1, height = 1))
        harness.requestBehavior = { _, onResult -> onResult(PixelCopy.SUCCESS) }

        harness.controller.capture()

        val snapshot = harness.controller.currentSnapshot() as FakeFrame
        assertEquals(1, snapshot.width)
        assertEquals(1, snapshot.height)
        assertTrue(harness.requests.single().isRecycled)
    }

    @Test
    fun recyclesPreviousSnapshotWhenNewCaptureSucceeds() {
        val harness = Harness()
        val stale = FakeFrame(540, 1200)
        harness.store.snapshot = stale
        harness.requestBehavior = { _, onResult -> onResult(PixelCopy.SUCCESS) }

        harness.controller.capture()

        assertTrue(stale.isRecycled)
        val latest = harness.controller.currentSnapshot() as FakeFrame
        assertEquals(540, latest.width)
        assertEquals(1200, latest.height)
        assertFalse(latest.isRecycled)
    }

    @Test
    fun recyclesFrameAndClearsStaleSnapshotWhenCopyFails() {
        val harness = Harness()
        val stale = FakeFrame(540, 1200)
        harness.store.snapshot = stale
        val failureResult = PixelCopy.SUCCESS + 1
        harness.requestBehavior = { _, onResult -> onResult(failureResult) }

        harness.controller.capture()

        val allocated = harness.requests.single()
        assertTrue(allocated.isRecycled)
        assertTrue(stale.isRecycled)
        assertNull(harness.controller.currentSnapshot())
        assertEquals(1, harness.warnings.size)
    }

    @Test
    fun catchesBackingSurfaceFailureFromPixelCopyAndClearsStaleSnapshot() {
        val harness = Harness()
        val stale = FakeFrame(540, 1200)
        harness.store.snapshot = stale
        harness.requestBehavior = { _, _ ->
            throw IllegalArgumentException("Window doesn't have a backing surface!")
        }

        harness.controller.capture()

        val allocated = harness.requests.single()
        assertTrue(allocated.isRecycled)
        assertTrue(stale.isRecycled)
        assertNull(harness.controller.currentSnapshot())
        assertEquals(1, harness.warnings.size)
        assertTrue(harness.warnings.single().contains("Window doesn't have a backing surface!"))
    }

    @Test
    fun catchesIllegalStateFromPixelCopyAndClearsStaleSnapshot() {
        val harness = Harness()
        val stale = FakeFrame(540, 1200)
        harness.store.snapshot = stale
        harness.requestBehavior = { _, _ -> throw IllegalStateException("surface released") }

        harness.controller.capture()

        val allocated = harness.requests.single()
        assertTrue(allocated.isRecycled)
        assertTrue(stale.isRecycled)
        assertNull(harness.controller.currentSnapshot())
        assertEquals(1, harness.warnings.size)
        assertTrue(harness.warnings.single().contains("IllegalStateException"))
    }

    @Test
    fun catchesAllocationFailureAndClearsStaleSnapshot() {
        val harness = Harness()
        val stale = FakeFrame(540, 1200)
        harness.store.snapshot = stale
        harness.allocateFailure = IllegalArgumentException("width and height must be > 0")

        harness.controller.capture()

        assertTrue(harness.requests.isEmpty())
        assertTrue(stale.isRecycled)
        assertNull(harness.controller.currentSnapshot())
        assertEquals(1, harness.warnings.size)
    }

    @Test
    fun dropsFrameWhenActivityIsGoneBeforeCallback() {
        val harness = Harness()
        harness.controller.capture()
        val (frame, callback) = harness.pending!!

        harness.alive = false
        callback(PixelCopy.SUCCESS)

        assertTrue(frame.isRecycled)
        assertNull(harness.controller.currentSnapshot())
        assertTrue(harness.warnings.isEmpty())
    }

    @Test
    fun dropsFrameWhenMaskAppearsBeforeCallback() {
        val harness = Harness()
        harness.controller.capture()
        val (frame, callback) = harness.pending!!
        val maskFrame = FakeFrame(540, 1200)
        harness.store.snapshot = maskFrame
        harness.maskActive = true

        callback(PixelCopy.SUCCESS)

        assertTrue(frame.isRecycled)
        assertSame(maskFrame, harness.controller.currentSnapshot())
        assertFalse(maskFrame.isRecycled)
        assertTrue(harness.warnings.isEmpty())
    }

    @Test
    fun dropsAlreadyRecycledFrameBeforeScaling() {
        val harness = Harness()
        harness.controller.capture()
        val (frame, callback) = harness.pending!!

        frame.recycle()
        callback(PixelCopy.SUCCESS)

        assertTrue(frame.isRecycled)
        assertEquals(1, frame.recycleCount)
        assertNull(harness.controller.currentSnapshot())
    }

    @Test
    fun keepsSnapshotWhileMaskIsAttached() {
        val harness = Harness()
        val held = FakeFrame(540, 1200)
        harness.store.snapshot = held
        harness.maskActive = true

        harness.controller.recycleStartupSnapshot()

        assertSame(held, harness.controller.currentSnapshot())
        assertFalse(held.isRecycled)

        harness.maskActive = false
        harness.controller.recycleStartupSnapshot()

        assertNull(harness.controller.currentSnapshot())
        assertTrue(held.isRecycled)
    }

    private class Harness(
        private var probe: StartupSnapshotProbe = readyProbe(),
    ) {
        val store = StartupSnapshotStore()
        val allocations = mutableListOf<Pair<Int, Int>>()
        val requests = mutableListOf<FakeFrame>()
        val warnings = mutableListOf<String>()
        var alive = true
        var maskActive = false
        var allocateFailure: RuntimeException? = null
        var requestBehavior: (FakeFrame, (Int) -> Unit) -> Unit = { _, _ -> }
        var pending: Pair<FakeFrame, (Int) -> Unit>? = null

        val controller = StartupSnapshotController(
            store = store,
            probe = { probe },
            allocate = { width, height ->
                allocations += width to height
                allocateFailure?.let { throw it }
                FakeFrame(width, height)
            },
            request = { frame, onResult ->
                val fake = frame as FakeFrame
                requests += fake
                pending = fake to onResult
                requestBehavior(fake, onResult)
            },
            isTargetAlive = { alive },
            hasActiveMask = { maskActive },
            warn = { warnings += it },
        )
    }

    private class FakeFrame(
        override val width: Int,
        override val height: Int,
        initiallyRecycled: Boolean = false,
    ) : StartupSnapshotFrame {
        override var isRecycled: Boolean = initiallyRecycled
            private set

        var recycleCount: Int = 0
            private set

        override fun recycle() {
            if (isRecycled) {
                return
            }
            isRecycled = true
            recycleCount += 1
        }

        override fun scale(width: Int, height: Int): StartupSnapshotFrame = FakeFrame(width, height)
    }

    companion object {
        private fun readyProbe(width: Int = 1080, height: Int = 2400) = StartupSnapshotProbe(
            hasWindow = true,
            decorAttached = true,
            hasWindowToken = true,
            decorVisible = true,
            width = width,
            height = height,
        )
    }
}
