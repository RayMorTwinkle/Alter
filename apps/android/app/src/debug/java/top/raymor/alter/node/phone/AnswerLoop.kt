package top.raymor.alter.node.phone

import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.UUID
import kotlin.math.*
import kotlinx.coroutines.*
import top.raymor.alter.node.core.Pairing
import top.raymor.alter.node.core.json

/** Standalone app_process probe. Uses only the loopback fixture, never touches Telecom or app storage. */
internal object AnswerLoop {
    @JvmStatic fun main(args: Array<String>) {
        runBlocking {
            val pair = Pairing("test", "http://127.0.0.1:" + args[0].toInt(), "test", args[1], "")
            val id = UUID.randomUUID().toString()
            val api = AnswerApi(pair, id)
            val prepared = api.prepare(id, "请留言。", "只代为记录")
            api.start(id, prepared.token)
            api.connected()
            var number = 0
            val job = Job()
            val loop = AnswerPcm(CoroutineScope(job + Dispatchers.IO)) { voice, emit -> api.turn(++number, voice, emit) }
            val tone = ByteBuffer.allocate(SIZE).order(ByteOrder.LITTLE_ENDIAN).apply {
                repeat(SIZE / 2) { putShort((8000 * sin(it * PI / 24)).toInt().toShort()) }
            }.array()
            val silence = ByteArray(SIZE)
            loop.greet(prepared.greeting)
            check(loop.playback.receive().any { it != 0.toByte() })
            repeat(5) {
                repeat(20) { loop.rx(tone) }
                check(loop.playback.receive().isEmpty())
                val end = System.nanoTime()
                repeat(15) { delay(20); loop.rx(silence) }
                val sent = System.nanoTime()
                val tx = withTimeout(8000) { loop.playback.receive() }
                val first = System.nanoTime()
                check(tx.size == FRAME_BYTES && tx.any { it != 0.toByte() })
                println("endpointMs=${(sent-end)/1e6} firstTxMs=${(first-end)/1e6}")
            }
            job.cancelAndJoin()
            api.control(json("op" to "finish", "id" to id, "reason" to "ended"))
        }
        kotlin.system.exitProcess(0)
    }
}
