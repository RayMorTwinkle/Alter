package top.raymor.alter.node.phone

import org.junit.Assert.assertEquals
import org.junit.Test

class SmsClassifierTest {
    @Test fun verificationWinsOverFooter() {
        assertEquals(SmsClassification("verification"), SmsClassifier.classify("106", "验证码为【一二三四】"))
        for ((body, code) in listOf("【银行】尾号1234，验证码：038291，5分钟有效" to "038291",
            "6482 是您的登录验证码，请勿泄露" to "6482", "动态密码为 563298，拒收请回T" to "563298",
            "【平台】驗證碼 12345678" to "12345678", "验证码为：AB56ef" to "AB56ef")) {
            assertEquals(SmsClassification("verification", code), SmsClassifier.classify("106123", body))
        }
    }
    @Test fun marketing() {
        for (body in listOf("特惠会员福利", "新客优惠券立减10元", "活动通知，退订回复T", "领取礼品，回T", "新品上线，拒收请回复N"))
            assertEquals("marketing", SmsClassifier.classify("106123", body).category)
    }
    @Test fun transactionsAndDeliveries() {
        for (body in listOf("【银行】尾号4567入账1500元，余额2000元", "您尾号9012信用卡还款成功", "本月账单应还1234.56元",
            "您的包裹已到，取件码123456", "【顺丰】单号123456789正在派送", "快递柜取货码 5678，请及时领取", "今晚一起吃饭吗？"))
            assertEquals("other", SmsClassifier.classify("10695555", body).category)
    }
}
