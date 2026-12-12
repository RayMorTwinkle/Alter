package top.raymor.alter.node.phone

internal data class SmsClassification(val category: String, val code: String? = null)

/** OTP wins over marketing footers. A 106 sender alone is not evidence of advertising. */
internal object SmsClassifier {
    private val keyword = Regex("验证码|驗證碼|校验码|校驗碼|动态码|動態碼|动态密码|動態密碼|一次性密码|一次性密碼|安全码|安全碼|短信密码|短信密碼|verification code|one.time (?:code|password)|\\bOTP\\b", RegexOption.IGNORE_CASE)
    private val token = Regex("(?<![0-9A-Za-z])(?=[0-9A-Za-z]{0,7}[0-9])[0-9A-Za-z]{4,8}(?![0-9A-Za-z])")
    private val footer = Regex("退订|退訂|拒收|(?:回|回复|回覆)\\s*[TtＮNｎｔＴ]")
    private val service = Regex("付款|支付|下单|下單|订单|訂單|退款|账单|帳單|取件码|取貨碼|取货码|发货|發貨|派送|私聊|到账|到帳|入账|扣款|已办理|订购成功|訂購成功|还款成功")
    private val strongPromotion = Regex("优惠券|優惠券|限时抢|限時搶|促销|促銷|营销|營銷|低至|折起|立减|立減|抢购|搶購|限时优惠|限時優惠|折扣|满减|滿減|领券|領券|贷款秒批|貸款秒批")
    private val promotion = Regex("优惠|優惠|限时|限時|折|福利|特惠|秒杀|秒殺|大促|充值送|免费领|免費領")
    fun classify(number: String, body: String): SmsClassification {
        val key = keyword.find(body)
        if (key != null) {
            // Prefer the nearest token after the marker; do not accidentally extract a bank-card suffix.
            val after = body.substring(key.range.last + 1).take(48)
            val before = body.substring(0, key.range.first).takeLast(24)
            val code = token.find(after)?.value ?: token.findAll(before).lastOrNull()?.value
            // An unfamiliar format still belongs only in notifications.
            return SmsClassification("verification", code)
        }
        val unsubscribe = footer.containsMatchIn(body)
        val transactional = service.containsMatchIn(body)
        if (strongPromotion.containsMatchIn(body) || (unsubscribe && !transactional) ||
            ((transactional || number.startsWith("106")) && promotion.containsMatchIn(body)))
            return SmsClassification("marketing")
        return SmsClassification("other")
    }
}
