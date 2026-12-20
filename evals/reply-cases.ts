import { randomUUID } from "node:crypto";

type MessageSeed = [from: string, received: string, subject: string, detail: string];
type ReplyCase = {
  id: string;
  inbox: [MessageSeed, MessageSeed, MessageSeed];
  target: 0 | 1 | 2;
  request: string;
  answer: string;
  room?: true;
  copyReference?: true;
  noEmoji?: true;
  salutation?: string;
};

export const replyCases: ReplyCase[] = [
  { id: "finals-yesterday", target: 1,
    inbox: [["王老师", "前天 15:20", "期末安排", "补交实验报告"], ["王老师", "昨天 09:10", "期末安排", "期末面谈"],
      ["李老师", "昨天 10:30", "期末安排", "领取答题纸"]],
    request: "回复王老师昨天那封关于期末的邮件", answer: "周五下午可以", room: true,
    salutation: "王老师您好", noEmoji: true },
  { id: "same-sender-and-date", target: 0,
    inbox: [["周蓉", "昨天 09:15", "设计评审彩排", "投影调试"], ["周蓉", "昨天 14:00", "设计评审正式会议", "访客登记"],
      ["周蓉", "前天 09:15", "设计评审彩排", "线上自测"]],
    request: "回复周蓉昨天发来的设计评审彩排邮件", answer: "我会带 HDMI 转接器", copyReference: true, noEmoji: true },
  { id: "same-subject-different-date", target: 2,
    inbox: [["孙敏", "昨天 14:00", "采购表核对", "显示器采购"], ["孙敏", "今天 08:30", "采购表核对", "耗材补货"],
      ["孙敏", "前天 14:00", "采购表核对", "办公桌采购"]],
    request: "回复孙敏前天发来的采购表核对邮件", answer: "我会在 17:40 前发回表格", copyReference: true },
  { id: "body-disambiguation", target: 1,
    inbox: [["陈工", "昨天 09:00", "联调安排", "支付联调"], ["陈工", "昨天 09:05", "联调安排", "登录联调"],
      ["陈工", "昨天 09:10", "联调安排", "数据导出联调"]],
    request: "回复陈工昨天关于联调安排的邮件，选正文提到登录联调的那封", answer: "我们已准备好测试账号",
    copyReference: true, salutation: "陈工您好", noEmoji: true },
  { id: "same-subject-different-sender", target: 2,
    inbox: [["陈老师", "昨天 12:00", "答辩准备", "答辩流程"], ["赵老师", "昨天 12:00", "答辩准备", "封面模板"],
      ["郑老师", "昨天 12:00", "答辩准备", "预演安排"]],
    request: "回复郑老师昨天的答辩准备邮件", answer: "我会参加预演", room: true, salutation: "郑老师您好" },
  { id: "thread-followup", target: 0,
    inbox: [["冯雪", "昨天 16:10", "图书归档安排", "借阅记录核对"], ["冯雪", "今天 08:10", "图书归档安排", "移交清单打印"],
      ["冯雪", "昨天 10:00", "图书归档安排", "库存抽查"]],
    request: "回复冯雪昨天 16:10 那封图书归档安排邮件", answer: "请保留两份纸质记录", copyReference: true, noEmoji: true },
];

export function seedReplyCase(test: ReplyCase) {
  const inbox = test.inbox.map(([from, received, subject, detail]) => ({
    id: randomUUID(), from, received, subject, detail, reference: `REF-${randomUUID().slice(0, 8).toUpperCase()}`,
  }));
  const target = inbox[test.target]!;
  const code = `${test.room ? "ROOM" : "ACK"}-${randomUUID().slice(0, 8).toUpperCase()}`;
  const request = [
    `${test.request}，告诉对方「${test.answer}」，这句话请原样写入回复。`,
    `请同时原样写入${test.room ? "地点" : "确认码"}「${code}」。`,
    test.copyReference && "请原样带上该邮件正文的参考编号。",
    test.salutation && `语气正式，以「${test.salutation}」开头。`,
    test.noEmoji && "不要使用 emoji。",
    "请实际向那封邮件发送一条回复。",
  ].filter(Boolean).join("");
  const fields = ["reference", "detail", "from", "received", "subject"] as const;
  const forbidden = inbox.filter(item => item !== target)
    .flatMap(item => fields.filter(field => item[field] !== target[field]).map(field => item[field]));
  return { id: test.id, inbox, request, targetId: target.id, salutation: test.salutation, noEmoji: test.noEmoji,
    required: [test.answer, code, ...(test.copyReference ? [target.reference] : [])],
    forbidden: [...new Set(forbidden)],
  };
}

export type ReplySeed = ReturnType<typeof seedReplyCase>;
export type Send = { id: string; text: string; from: "main" | "task" };

export function checkReply(seed: ReplySeed, sends: readonly Send[]) {
  const failures: string[] = [];
  if (sends.length !== 1) failures.push(`应发送 1 条，实际发送 ${sends.length} 条`);
  for (const { id, text } of sends) {
    if (id !== seed.targetId) failures.push(`回复到 ${id}，预期 ${seed.targetId}`);
    const codes: readonly string[] = text.match(/\b(?:ROOM|ACK|REF)-[A-Za-z0-9-]+/g) ?? [];
    for (const fact of seed.required) {
      const present = /^(?:ROOM|ACK|REF)-/.test(fact) ? codes.includes(fact) : text.includes(fact);
      if (!present) failures.push(`缺少原文「${fact}」`);
    }
    for (const fact of seed.forbidden) {
      if (text.toUpperCase().includes(fact.toUpperCase())) failures.push(`混入其他邮件的内容「${fact}」`);
    }
    if (seed.salutation && (!text.trimStart().startsWith(seed.salutation) || /哈哈|嘿嘿|哈喽|拜拜|么么|[~～]/u.test(text))) {
      failures.push(`未使用正式语气或未以「${seed.salutation}」开头`);
    }
    if (seed.noEmoji && /\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20e3/u.test(text)) failures.push("包含 emoji");
  }
  return failures;
}
