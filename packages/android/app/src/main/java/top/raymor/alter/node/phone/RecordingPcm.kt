package top.raymor.alter.node.phone

import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.ArrayBlockingQueue

// One Rx clock. Bound Tx skew to 100 ms and leave silence where the peer hasn't connected.
internal class RecordingPcm {
    private val tx = ArrayBlockingQueue<ByteArray>(10)
    fun offer(frame: ByteArray) {
        if (!tx.offer(frame)) { tx.poll(); tx.offer(frame) }
    }
    fun mix(rx: ByteArray): ByteArray {
        val out = ByteBuffer.wrap(rx.copyOf()).order(ByteOrder.LITTLE_ENDIAN)
        repeat(rx.size / FRAME_BYTES) { part ->
            val input = tx.poll() ?: return@repeat
            val up = ByteBuffer.wrap(input).order(ByteOrder.LITTLE_ENDIAN)
            for (i in 0 until FRAME_BYTES step 2) {
                val pos = part * FRAME_BYTES + i
                out.putShort(pos, ((out.getShort(pos).toInt() + up.short) / 2).toShort())
            }
        }
        return out.array()
    }
}
