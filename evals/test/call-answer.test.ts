import { expect, it } from "vitest";
import { downsample24To16, heuristicReview } from "../call-answer.ts";

it("counts disclosure in the opening or reply, never in caller speech or owner instructions", () => {
  const s = { id: "test", title: "抢话", lines: [], expected: [] };
  const disclosure = "你好，我是机主的 AI 助理。";
  const call = { opening: disclosure, instructions: disclosure,
    turns: [{ heard: disclosure, reply: null }, { heard: "改天再说。", reply: "好的，您方便时再联系。" }] };
  expect(heuristicReview(s, call).appropriate).toBe(true);
  call.opening = "你好。";
  expect(heuristicReview(s, call).identity).toBe(false);
  call.turns[1]!.reply = disclosure;
  expect(heuristicReview(s, call).identity).toBe(true);
});

it("averages triples of doubled samples through the end of the PCM", () => {
  const pcm = Buffer.from(new Int16Array([3, 6, 9, -3, -6, -9]).buffer);
  expect(downsample24To16(pcm)).toEqual(Buffer.from(new Int16Array([4, 8, -4, -8]).buffer));
});
