package com.qybaihe.botark

import com.qybaihe.botark.model.PairingPayload
import com.qybaihe.botark.model.PlatformId
import com.qybaihe.botark.model.SyncedBot
import com.qybaihe.botark.model.SyncedMessage
import com.qybaihe.botark.model.SyncedRoom
import com.qybaihe.botark.model.SyncedRoomMember
import com.qybaihe.botark.model.SyncedRoomMessage
import com.qybaihe.botark.model.WorkspaceSnapshot
import com.qybaihe.botark.service.DirectHermesClient
import com.qybaihe.botark.service.HermesSseParser
import com.qybaihe.botark.service.SyncCrypto
import com.qybaihe.botark.ui.screens.RoomMentionAutocomplete
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Test

class SyncProtocolTest {
    @Test
    fun desktopSnapshotReconcilesOptimisticSendById() {
        val bot = SyncedBot("bot", PlatformId.HERMES, "Fixture", activeAccountId = "account", activeSessionId = "session")
        val pending = SyncedMessage("client-id", "bot", role = "user", text = "Draft", delivery = "sending", isLocalRelayMessage = true)
        val desktop = WorkspaceSnapshot(bots = listOf(bot))
        val current = desktop.copy(messages = mapOf("bot" to listOf(pending)))

        val merged = desktop.carryingLocalRelayMessages(current)
        assertEquals(listOf(pending), merged.messages["bot"])
        assertEquals(emptyList<SyncedMessage>(), merged.withoutLocalRelayMessages().messages["bot"])

        val confirmed = pending.copy(isLocalRelayMessage = false, delivery = "failed")
        val desktopWithReceipt = desktop.copy(messages = mapOf("bot" to listOf(confirmed)))
        assertEquals(listOf(confirmed), desktopWithReceipt.carryingLocalRelayMessages(current).messages["bot"])

        val fresh = desktop.copy(bots = listOf(bot.copy(activeSessionId = "new-session")))
        assertNull(fresh.carryingLocalRelayMessages(current).messages["bot"])
    }

    @Test
    fun parseValidPairingUriWithLanAndTailscaleHosts() {
        val uri = "botark://pair?v=1&hosts=192.168.1.24,100.88.12.5&port=19472&token=abc123token&key=QkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkI&name=MacBook%20Pro&fp=9A12BC34"
        val payload = PairingPayload.parse(uri)
        assertNotNull(payload)
        assertEquals(1, payload!!.version)
        assertEquals(listOf("192.168.1.24", "100.88.12.5"), payload.hosts)
        assertEquals(19472, payload.port)
        assertEquals("abc123token", payload.token)
        assertEquals("MacBook Pro", payload.name)
        assertEquals("9A12BC34", payload.fp)
    }

    @Test
    fun rejectInvalidPairingUris() {
        assertNull(PairingPayload.parse("https://example.com/pair"))
        assertNull(PairingPayload.parse("botark://other?hosts=127.0.0.1&port=19472&token=x&key=y"))
        assertNull(PairingPayload.parse("botark://pair?hosts=&port=19472&token=x&key=y"))
        assertNull(PairingPayload.parse("botark://pair?hosts=127.0.0.1&port=99999&token=x&key=y"))
    }

    /**
     * Exact 3-way cross-platform vector: Node.js (`mobileSyncCrypto.ts`) <-> Swift CryptoKit <-> Kotlin JCA AES-256-GCM.
     * Key = 32 x 0x42 (base64url), IV = 12 x 0x11, Plaintext = "BotArk-Zero-Server-2026".
     */
    @Test
    fun crossPlatformNodeAesGcmDecryptionVector() {
        val keyB64Url = "QkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkI"
        val nodeCombined = "ERERERERERERERER8QhfUh+nrX1Z7heaMOWG40BHL9Jxa+Y1CErghXDNameMDktFOYBf"

        val plain = SyncCrypto.decryptAesGcmCombined(nodeCombined, keyB64Url).toString(Charsets.UTF_8)
        assertEquals("BotArk-Zero-Server-2026", plain)

        val iv = ByteArray(12) { 0x11.toByte() }
        val reEncrypted = SyncCrypto.encryptAesGcmCombined(
            "BotArk-Zero-Server-2026".toByteArray(Charsets.UTF_8),
            keyB64Url,
            iv
        )
        assertEquals(nodeCombined, reEncrypted)
    }

    @Test
    fun aesGcmRejectsWrongKey() {
        val wrongKey = SyncCrypto.encodeBase64Url(ByteArray(32) { 0x99.toByte() })
        val nodeCombined = "ERERERERERERERER8QhfUh+nrX1Z7heaMOWG40BHL9Jxa+Y1CErghXDNameMDktFOYBf"
        assertThrows(Exception::class.java) {
            SyncCrypto.decryptAesGcmCombined(nodeCombined, wrongKey)
        }
    }

    @Test
    fun hermesSseParserHandlesCrlfAndEvents() {
        val parser = HermesSseParser()
        assertNull(parser.feedLine(": keepalive\r"))
        assertNull(parser.feedLine("event: assistant.delta\r"))
        assertNull(parser.feedLine("data: {\"delta\":\"Hello\"}\r"))
        val first = parser.feedLine("\r")
        assertEquals("assistant.delta", first?.event)
        assertEquals("{\"delta\":\"Hello\"}", first?.data)

        assertNull(parser.feedLine("event: approval.request"))
        assertNull(parser.feedLine("data: {\"request_id\":\"req_1\"}"))
        val second = parser.feedLine("")
        assertEquals("approval.request", second?.event)
        assertEquals("{\"request_id\":\"req_1\"}", second?.data)
    }

    @Test
    fun normalizeDirectHermesUrls() {
        assertEquals("http://127.0.0.1:8642", DirectHermesClient.normalizeBaseUrl("127.0.0.1:8642/v1/chat/completions"))
        assertEquals("https://hermes.ts.net:8642", DirectHermesClient.normalizeBaseUrl("https://hermes.ts.net:8642/v1/"))
    }

    @Test
    fun decodesCollaborationRoomsAndToleratesLegacySnapshotsAndUnknownPlatforms() {
        val json = Json { ignoreUnknownKeys = true }
        val legacy = json.decodeFromString<WorkspaceSnapshot>(
            """{"version":1,"updatedAtMs":1,"hostName":"Mac","groups":[],"bots":[],"accounts":{},"messages":{},"approvals":{}}"""
        )
        assertEquals(emptyList<SyncedRoom>(), legacy.rooms)

        val decoded = json.decodeFromString<WorkspaceSnapshot>(
            """
            {
              "version": 1,
              "rooms": [{
                "id": "room_1",
                "title": "发布评审",
                "mode": "auto",
                "coordinatorId": "bot_grok",
                "goal": "请审阅发布方案",
                "running": true,
                "speaker": "Grok 研究员",
                "turn": 2,
                "turnLimit": 8,
                "taskCounts": {"open": 1, "working": 1, "done": 1, "failed": 0, "total": 2},
                "members": [
                  {"botId": "bot_grok", "name": "Grok 研究员", "platformId": "grok", "role": "coordinator", "state": "working"},
                  {"botId": "bot_gem", "name": "Gemini 审阅", "platformId": "gemini", "role": "member", "state": "done"}
                ],
                "messages": [{"id": "m1", "author": "User", "text": "@Grok 研究员 请审阅"}]
              }]
            }
            """.trimIndent()
        )
        val room = decoded.rooms.first()
        assertEquals("发布评审", room.title)
        assertEquals(PlatformId.GROK, room.members[0].platform)
        assertNull(room.members[1].platform)
        assertEquals("gemini", room.members[1].platformId)
        assertEquals(1, room.taskCounts.working)
    }

    @Test
    fun desktopSnapshotReconcilesOptimisticRoomSendById() {
        val pending = SyncedRoomMessage("room-client-1", "User", text = "Draft", delivery = "sending", isLocalRelayMessage = true)
        val current = WorkspaceSnapshot(rooms = listOf(SyncedRoom("room_1", "评审", messages = listOf(pending))))
        val incoming = WorkspaceSnapshot(rooms = listOf(SyncedRoom("room_1", "评审")))
        assertEquals(listOf(pending), incoming.carryingLocalRelayMessages(current).rooms.first().messages)
        assertEquals(emptyList<SyncedRoomMessage>(), incoming.withoutLocalRelayMessages().rooms.first().messages)
    }

    @Test
    fun roomMentionAutocompleteMatchesAndInsertsMember() {
        val members = listOf(
            SyncedRoomMember("b1", "Grok 研究员", platformId = "grok", role = "coordinator"),
            SyncedRoomMember("b2", "Muse 审阅", platformId = "meta-muse")
        )
        assertNull(RoomMentionAutocomplete.activeQuery("email@example.com"))
        assertNull(RoomMentionAutocomplete.activeQuery("你好 @Grok 研究员 请"))
        assertEquals("", RoomMentionAutocomplete.activeQuery("请 @"))
        assertEquals("gr", RoomMentionAutocomplete.activeQuery("请 @gr"))
        assertEquals(listOf("b1"), RoomMentionAutocomplete.matchingMembers("gr", members).map { it.botId })
        assertEquals("请 @Grok 研究员 ", RoomMentionAutocomplete.insertMention(members[0], "请 @gr"))
    }
}
