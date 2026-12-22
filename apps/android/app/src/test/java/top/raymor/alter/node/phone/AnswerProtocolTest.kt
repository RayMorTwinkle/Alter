package top.raymor.alter.node.phone

import com.sun.net.httpserver.HttpServer
import java.io.IOException
import java.net.InetSocketAddress
import kotlinx.coroutines.*
import kotlinx.coroutines.test.runTest
import okio.Buffer
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import top.raymor.alter.node.core.Pairing
import top.raymor.alter.node.core.json
import top.raymor.alter.node.phone.AnswerState.Action.*

class AnswerProtocolTest {
    private fun audio() = json("encoding" to "pcm_s16le", "sampleRate" to 24000, "channels" to 1, "data" to "AQI=")
    private val preparation = json("ok" to true, "id" to "ring", "preparationId" to "p",
        "expiresAt" to 12345, "greeting" to audio(), "apology" to audio())
    private val frame = """{"type":"audio","seq":0,"data":"AQI="}""" + "\n"
    private val end = """{"type":"end","turn":1}""" + "\n"

    @Test fun duplicateRingCannotRestartAutomaticAnswerEvenAfterRestart() {
        val rings = AnswerRings(null)
        assertTrue(rings.schedule("first"))
        assertFalse(rings.schedule("first"))
        rings.attempt("first")
        assertFalse(rings.schedule("first"))
        val restarted = AnswerRings("first")
        assertFalse(restarted.schedule("first"))
        assertTrue(restarted.schedule("next"))
    }

    @Test fun missingOrCorruptApologyNeverPicksUp() {
        for (data in listOf(null, "AA==", "?", "")) {
            preparation.put("apology", data?.let { audio().put("data", it) })
            val fault = assertThrows(AnswerFailure::class.java) { prepared(preparation, "ring") }
            assertEquals("apology", fault.stage)
            val state = AnswerState("ring")
            assertEquals(STOP, state.fail(fault, false))
            assertEquals(STOP, state.prepared(true))
            assertEquals("cancelled", state.finish().getString("reason"))
        }
        assertEquals(STOP, AnswerState("ring").prepared(false))
    }

    private fun live() = AnswerState("ring").apply {
        assertEquals(PICK_UP, prepared(true))
        offHook()
        assertEquals(APOLOGIZE, fail(AnswerFailure("model", "quota"), true))
    }

    @Test fun failureEndsSameCallEvenIfApologyFails() {
        for (played in listOf(true, false)) {
            val state = live()
            assertEquals(HANG_UP, state.playbackDone(played, true))
            state.hungUp(true)
            val body = state.finish()
            assertEquals("failed", body.getString("reason"))
            assertEquals("quota", body.getJSONObject("failure").getString("code"))
            val outcome = body.getJSONObject("deviceOutcome")
            assertEquals(if (played) "played" else "failed", outcome.getString("apology"))
            assertEquals("completed", outcome.getString("hangup"))
        }
    }

    @Test fun takeoverDuringApologyOrLostOwnershipPreventsHangup() {
        val state = live()
        state.stop(takeover = true)
        assertEquals(STOP, state.playbackDone(true, true))
        assertEquals("takeover", state.finish().getString("reason"))
        assertEquals("not-needed", state.finish().getJSONObject("deviceOutcome").getString("hangup"))
        assertEquals(STOP, live().playbackDone(true, false))
    }

    @Test fun eofWithoutEndNeverReplaysPartialAudio() = runTest {
        for (partial in listOf(false, true)) {
            var requests = 0
            var chunks = 0
            val failure = runCatching {
                receiveTurn(1, { chunks++ }) { consume ->
                    requests++
                    consume(200, Buffer().writeUtf8(if (partial) frame else ""))
                }
            }.exceptionOrNull() as AnswerFailure
            assertEquals("transport", failure.stage)
            assertEquals(if (partial) 1 else 2, requests)
            assertEquals(if (partial) 1 else 0, chunks)
        }
    }

    @Test fun silenceAndExplicitErrorsDoNotRetry() = runTest {
        receiveTurn(1, { fail() }) { it(204, Buffer()) }
        for (line in listOf(frame + frame, end, """{"type":"error","error":{"stage":"tts","code":"quota"}}""" + "\n")) {
            var requests = 0
            val error = runCatching {
                receiveTurn(1, {}) { requests++; it(200, Buffer().writeUtf8(line)) }
            }.exceptionOrNull() as AnswerFailure
            assertEquals(if ("quota" in line) "quota" else "invalid", error.code)
            assertEquals(1, requests)
        }
        assertEquals("revoked", AnswerFailure.remote(null, 401).code)
    }

    @Test fun lateConflictOnInterruptedRequestIsIgnored() = runTest {
        val old = launch(start = CoroutineStart.UNDISPATCHED) {
            receiveTurn(1, { fail() }) {
                try { awaitCancellation() } finally { throw AnswerFailure.remote(null, 409) }
            }
        }
        old.cancelAndJoin()
        assertTrue(old.isCancelled)
        val conflict = runCatching { receiveTurn(2, {}) { throw AnswerFailure.remote(null, 409) } }
        assertEquals(409, (conflict.exceptionOrNull() as AnswerFailure).status)
    }

    @Test fun offlineReceiptSurvivesRestartAndStaysWithPairing() = runTest {
        val prefs = mutableMapOf<String, String>()
        fun receipts() = AnswerReceipts({ prefs.toMap() }) { key, v ->
            if (v == null) prefs.remove(key) else prefs[key] = v
        }
        val body = live().finish()
        receipts().remember("owner", body)
        receipts().drain("owner") { throw IOException() }
        receipts().drain("other") { fail() }
        assertEquals(1, prefs.size)
        receipts().drain("owner") {
            assertEquals("finish", it.getString("op"))
            assertEquals("ring", it.getString("id"))
            assertEquals("quota", it.getJSONObject("failure").getString("code"))
        }
        assertTrue(prefs.isEmpty())
    }

    @Test fun loopbackUsesOneEndpointAndResendsIdenticalTurnOnce() = runBlocking {
        val seen = mutableListOf<String>()
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/api/node/plugins/phone/answer") { exchange ->
            exchange.use {
                val body = it.requestBody.bufferedReader().readText()
                seen.add(body)
                val op = JSONObject(body).getString("op")
                val response = when (op) {
                    "prepare" -> preparation.toString()
                    "turn" -> if (seen.size == 4) "" else frame + end
                    else -> """{"ok":true}"""
                }.toByteArray()
                it.responseHeaders.add("Content-Type", if (op == "turn") "application/x-ndjson" else "application/json")
                it.sendResponseHeaders(200, response.size.toLong())
                it.responseBody.write(response)
            }
        }
        server.start()
        try {
            val api = AnswerApi(Pairing("local", "http://127.0.0.1:${server.address.port}", "", "test", ""), "ring")
            val result = api.prepare("ref", "hello", "")
            assertArrayEquals(byteArrayOf(1, 2), result.apology)
            api.start("ref", result.token)
            api.connected()
            var count = 0
            api.turn(1, byteArrayOf(1, 2)) { count++; assertArrayEquals(result.greeting, it) }
            assertEquals(1, count)
            assertEquals(listOf("prepare", "start", "connected", "turn", "turn"), seen.map { JSONObject(it).getString("op") })
            assertEquals(seen[3], seen[4])
            assertEquals("AQI=", JSONObject(seen[3]).getString("pcm"))
        } finally { server.stop(0) }
    }
}
