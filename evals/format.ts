export const percent = (value: number | null) => value === null ? "—" : (100 * value).toFixed(1) + "%";
export const cell = (value: string) => value.replaceAll("|", "\\|").replace(/\s*\n\s*/g, " ");
export function median(values: number[]) {
  if (!values.length) return "—";
  values.sort((a, b) => a - b);
  return String((values[Math.floor((values.length - 1) / 2)]! + values[Math.floor(values.length / 2)]!) / 2);
}
