import { expect, it } from "vitest";
import { validSettingsApply, validSettingsResult, validSettingsState, type SettingGroup, type SettingItem } from "../src/index.ts";

const item: SettingItem = {
  id: "device-name", title: "设备名称", state: "ok", detail: "x".repeat(500),
  control: { type: "text", value: "", placeholder: "输入设备名称" },
  actions: [{ id: "configure", label: "打开设置", style: "primary", confirm: "继续？", local: true }],
};
const group: SettingGroup = { id: "device", title: "设备", hint: "设备设置", pluginId: "device", items: [item] };
const state = (groups: unknown) => ({ type: "settings.state", settings: { groups } });

it("validates settings snapshots, limits and unambiguous IDs", () => {
  const items = Array.from({ length: 40 }, (_, i) => ({ ...item, id: `item-${i}` }));
  const groups = Array.from({ length: 20 }, (_, i) => ({ ...group, id: `group-${i}`, items: i === 0 ? items : [] }));
  expect(validSettingsState(state(groups))).toBe(true);
  expect(validSettingsState(state([]))).toBe(true);
  for (const scope of ["anywhere", "device", undefined])
    expect(validSettingsState(state([{ ...group, scope }]))).toBe(true);
  for (const scope of ["local", null, true])
    expect(validSettingsState(state([{ ...group, scope }]))).toBe(false);
  expect(validSettingsState(state([...groups, { ...group, id: "extra", items: [] }]))).toBe(false);
  expect(validSettingsState(state([{ ...group, items: [...items, item] }]))).toBe(false);
  expect(validSettingsState(state([{ ...group, items: [] }, group]))).toBe(false);
  expect(validSettingsState(state([group, { ...group, id: "duplicate-item" }]))).toBe(false);
  expect(validSettingsState(state([{ ...group, hint: "x".repeat(501) }]))).toBe(false);

  const actions = Array.from({ length: 4 }, (_, i) => ({ ...item.actions![0]!, id: `action-${i}` }));
  expect(validSettingsState(state([{ ...group, items: [{ ...item, actions }] }]))).toBe(true);
  for (const patch of [
    { id: "" }, { id: "x".repeat(257) }, { title: null }, { detail: "x".repeat(501) }, { state: "ready" },
    { control: { type: "toggle", value: "true" } }, { control: { type: "text", value: "", placeholder: "x".repeat(501) } },
    { actions: [...actions, { id: "another", label: "Another" }] }, { actions: [actions[0], actions[0]] },
    { actions: [{ ...actions[0], local: "true" }] }, { actions: [{ ...actions[0], style: "secondary" }] },
    { actions: [{ ...actions[0], label: "x".repeat(501) }] },
  ]) expect(validSettingsState(state([{ ...group, items: [{ ...item, ...patch }] }]))).toBe(false);
});

it("validates settings apply and result frames", () => {
  const apply = { type: "settings.apply", seq: 1, item: "device-name" };
  for (const change of [{ value: false }, { value: "" }, { value: "x".repeat(500) }, { action: "reset" }])
    expect(validSettingsApply({ ...apply, ...change })).toBe(true);
  for (const change of [{}, { value: null }, { value: 1 }, { action: "" }, { value: "x".repeat(501) }, { action: "reset", value: false }])
    expect(validSettingsApply({ ...apply, ...change })).toBe(false);

  const result = { type: "settings.result", seq: 1, ok: false, error: "失败" };
  expect(validSettingsResult(result)).toBe(true);
  expect(validSettingsResult({ type: "settings.result", seq: 2, ok: true })).toBe(true);
  for (const seq of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "1"]) {
    expect(validSettingsApply({ ...apply, value: "", seq })).toBe(false);
    expect(validSettingsResult({ ...result, seq })).toBe(false);
  }
  expect(validSettingsResult({ ...result, ok: "false" })).toBe(false);
  expect(validSettingsResult({ ...result, error: "x".repeat(501) })).toBe(false);
});
